import {
    certificateCommonName,
    classifyTlsFailureEvidence,
    deriveTlsDirection,
    resolveTlsPeerHost,
    summarizeTlsTransportFailure,
    tlsFatalAlert,
    TLS_FAILURE_HIGHLIGHT,
    TLS_KEY_EXCHANGE_MESSAGE,
    MISSING_SERVER_CERTIFICATE_DIAGNOSTIC,
    readTlsAlert,
    isTlsCorrelationAmbiguous,
} from './tls-core.js';
import { readTlsRecords, tlsPrimaryThrowable, tlsRecordBodyEnd, TLS_DIAGNOSTIC } from './tls-log-records.js';
import { readTlsHandshakeRecord, tlsRecordEvidence } from './tls-negotiation-records.js';
import { TlsNegotiation } from './tls-negotiation.js';
import { readTlsRuntime } from './tls-runtime.js';

// Typical JSSE line:
// javax.net.ssl|ALL|E4|ForkJoinPool.commonPool-worker-1|2026-03-04 08:18:36.531 GMT|null:-1|message...
const PRODUCED_CLIENT_CERTIFICATE =
    /^(?:Produced|Consuming)\s+client\s+Certificate(?:\s+handshake)?\s+message\b/i;

const CERTIFICATE_REQUEST_MESSAGE =
    /^(?:Consuming\s+|Produced\s+)?CertificateRequest\s+(?:handshake\s+)?message\b/i;

const CERTIFICATE_AUTHORITIES_START =
    /"certificate\s+authorities"\s*:\s*\[/i;

const CERT_SUBJECT_VALUE =
    /"subject"\s*:\s*"([^"]+)"/i;

const CERT_MESSAGE_END =
    /^\s*\)\s*$/;
	
// JSSE's cleanup after a socket error. An alert among these records belongs to that error.
const TRANSPORT_FOLLOW_UP = /^(?:Fatal: failed to send fatal alert|WRITE: \S+ alert\(|Raw write\b|Invalidated session|close the (?:underlying socket|SSL connection))/i;

function captureFailureReason(interaction, text, source, { closing, throwable, transportAlert, ...origin }) {
    if (!text) return null;
    interaction.failureEvidence ||= [];
    const evidence = classifyTlsFailureEvidence(text, {
        sawHandshakeFinished: interaction.sawHandshakeFinished, closing, throwable, transportAlert,
    });
    if (!evidence) return null;

    interaction.failureEvidence.push({ ...evidence, evidence: source, ...origin });

    if (!evidence.promotesHandshakeFailure) return evidence;

    if (
        interaction.failureReasonPriority == null ||
        evidence.priority >= interaction.failureReasonPriority
    ) {
        interaction.failureReason = evidence.text;
        interaction.failureReasonPriority = evidence.priority;
    }
    return evidence;
}

class Interaction {
    #negotiation = new TlsNegotiation();

    constructor() {
        this.rawLines = [];
        // Source positions are presentation metadata. Keep connection grouping,
        // failure classification and the complete raw record projection unchanged.
        this.observedRecords = [];
        this.threads = new Set();
		this.tids = new Set();
        this.startTs = Number.MAX_SAFE_INTEGER;
        this.endTs = Number.MIN_SAFE_INTEGER;
        this.startTsRaw = null;
        this.endTsRaw = null;
        this._lastObservedTs = null;
        this._missingClock = false;
        this._reversedClock = false;

        this.negotiatedCipherSuite = null;

        this.tlsVersion = null;
        this.cipherSuite = null;
        this.sni = null;
        this.peerHost = null;
        this._transportAlert = null;
        this.failureReason = null;
		this.failureReasonPriority = -1;
		this.failureEvidence = [];

        this.sawClientHello = false;
        this.sawServerHello = false;
        this.sawCertRequest = false;
        this.sawCertificateSelectionHint = false;
        this.sawHandshakeFinished = false;
        this.producedFinished = false;
        this.consumedFinished = false;
        this.helloRetryPending = false;
        this.correlationQuality = 'thread-based';
        this.correlationWarnings = [];
        this._serverHelloCount = 0;
        this._finishedMessages = new Set();
        this.localEndpointRole = null;

        this.outcome = 'unknown';


        this.direction = 'unknown';

        this.initiatedByLocal = false;
        this.initiatedByPeer = false;


        this.warningHighlights = [];
		
		this.sawProducedClientCertificate = false;
		this.clientCertSubject = null;
		this.clientCertSubjectCn = null;

		this.certificateAuthorities = [];
		this.certificateAuthoritiesRaw = null;
		this.certificateAuthoritiesText = null;
		this.sawCertificateAuthoritiesBlock = false;

		this._captureProducedClientCertificate = false;
		this._clientCertCaptureBudget = 0;
		this._captureCertificateRequest = false;
		this._captureCertificateAuthorities = false;
		this._certificateRequestCaptureBudget = 0;
    }

    hasAnyContent() {
        return this.rawLines.length > 0;
    }

    // The exception is deliberately narrow: exactly one client key-exchange
    // observation, not an unfinished multi-stage handshake. Unrelated logger
    // records are not handshake stages.
    hasIsolatedClientKeyExchange() {
        if (isTlsCorrelationAmbiguous(this)) return false;
        const stages = this.observedRecords.filter(record =>
            /^(?:Produced|Consuming)\s+.*\bhandshake message\b/i.test(record.message));
        if (stages.length !== 1) return false;
        const exchange = stages[0].message.match(TLS_KEY_EXCHANGE_MESSAGE);
        return Boolean(exchange && /ClientKeyExchange$/i.test(exchange[2]));
    }

    hasHandshakeContext() {
        return Boolean(
            this.sawClientHello ||
            this.sawServerHello ||
            this.initiatedByLocal ||
            this.initiatedByPeer ||
            this.sawHandshakeFinished ||
            this.producedFinished ||
            this.consumedFinished ||
            this.helloRetryPending ||
            this.sawCertRequest ||
            this.#negotiation.explicitVersions.length ||
            this.#negotiation.explicitCiphers.length ||
            this.observedRecords.some(record => ['certificate', 'certificateverify', 'encryptedextensions', 'newsessionticket', 'endofearlydata'].includes(record.handshakeKind)) ||
            this.failureReason || this.failureEvidence.some(evidence => evidence.key === 'socket_timeout') ||
            this.observedRecords.some(record => /\b(?:READ|WRITE):\s*(?:TLS|SSL)v[0-9.]+\s+application[ _]data,/i.test(record.message)) ||
            (this.observedRecords.some(record => TLS_KEY_EXCHANGE_MESSAGE.test(record.message))
                && !this.hasIsolatedClientKeyExchange())
        );
    }

    isRealHandshakeInteraction() {
        // Retention and attribution are distinct. Even an isolated exchange
        // stays in the report, with an unknown outcome.
        return this.hasHandshakeContext()
            || this.#negotiation.earlyPayload.length > 0
            || this.observedRecords.some(record => TLS_KEY_EXCHANGE_MESSAGE.test(record.message));
    }

    // The isolated ClientKeyExchange exception needs protocol-appropriate
    // evidence of a fresh handshake BEFORE its first Finished or terminal
    // failure. TLS 1.3 and abbreviated TLS 1.2 have no ClientKeyExchange.
    // See RFC 8446 section 2 and RFC 5246 section 7.3. This is a conservative
    // thread-based heuristic, not a wire connection identifier.
    freshHandshakeEvidence() {
        if (isTlsCorrelationAmbiguous(this) || this.#negotiation.protocol().selected.status === 'inconsistent') return null;
        const headerLine = record => record.sourceStart + record.prefixLength - 1;
        const bodyField = (record, pattern) => {
            for (let offset = record.prefixLength; offset < record.bodyEnd - record.rawStart; offset++) {
                const line = this.rawLines[record.rawStart + offset];
                const match = line.match(pattern);
                if (match) return { value: match[1], line: record.sourceStart + offset };
            }
            return null;
        };
        const sessionId = record => bodyField(record, /^\s*"session id"\s*:\s*"((?:[0-9a-f]{2}){1,32})"\s*,?\s*$/i);
        let clientAction = null, clientHello = null, serverHello = null;
        let clientId = null, serverId = null, version = null, versionConflict = false;
        let clientExchange = null, encryptedExtensions = null, legacyFlight = false, fullFlight = false, resumptionRejected = false;
        const noteVersion = field => {
            if (!field) return;
            const normalized = field.value.toLowerCase();
            if (version && version.value !== normalized) versionConflict = true;
            if (!version) version = { ...field, value: normalized };
        };
        const evidenceAt = (terminal = null, finished = null) => {
            if (!clientHello || !serverHello || versionConflict) return null;
            const firstFinishedMatches = role => !finished || (
                (finished[2] == null || finished[2].toLowerCase() === role)
                && (finished[1].toLowerCase() === clientAction) === (role === 'client')
            );
            const result = (basis, extra) => ({
                basis,
                sourceLines: [...new Set([clientHello, serverHello, version?.line, ...extra,
                    terminal && headerLine(terminal)].filter(Number.isInteger))].sort((a, b) => a - b),
            });
            if (version?.value === 'tlsv1.3') {
                return !legacyFlight && encryptedExtensions && firstFinishedMatches('server')
                    ? result('tls13-encrypted-extensions', [encryptedExtensions]) : null;
            }
            if (encryptedExtensions) return null;
            if (clientExchange && firstFinishedMatches('client')) {
                return result('full-client-key-exchange', [clientExchange]);
            }
            // In TLS 1.2 a non-empty session ID echoed by the server supports
            // an abbreviated exchange. A ticket offer/capability message or
            // TLS 1.3's legacy session ID echo does NOT prove resumption.
            if (version?.value === 'tlsv1.2' && clientId && serverId
                && clientId.value.toLowerCase() === serverId.value.toLowerCase()
                && !resumptionRejected && !fullFlight && firstFinishedMatches('server')) {
                return result('tls12-resumed-session-id', [clientId.line, serverId.line]);
            }
            return null;
        };
        for (const record of this.observedRecords) {
            const { message } = record;
            if (record.handshakeKind === 'clienthello' && record.action) {
                clientAction = record.action;
                clientHello = headerLine(record);
                clientId = sessionId(record);
                serverHello = serverId = version = clientExchange = encryptedExtensions = null;
                versionConflict = legacyFlight = fullFlight = resumptionRejected = false;
                continue;
            }
            if (!clientAction) continue;
            if (record.handshakeKind === 'serverhello' && record.action) {
                if (record.action === clientAction) return null;
                serverHello = headerLine(record);
                serverId = sessionId(record);
                // Only a server-selected version or an explicit negotiation
                // diagnostic qualifies, not an offered or compatibility version.
                for (const observed of record.selectedVersions || []) {
                    noteVersion({ value: observed.value, line: observed.evidence.startLine });
                }
            }
            const negotiated = message.match(/^Negotiated (?:protocol version|TLS version):?\s*(TLSv1(?:\.[0-3])?)\b/i);
            if (negotiated) noteVersion({ value: negotiated[1], line: headerLine(record) });
            if (/^Session not resumed\b/i.test(message)) resumptionRejected = true;
            const exchange = message.match(TLS_KEY_EXCHANGE_MESSAGE);
            if (exchange || /^(?:Produced|Consuming) ServerHelloDone\b/i.test(message)) {
                legacyFlight = fullFlight = true;
                if (exchange && serverHello && /ClientKeyExchange$/i.test(exchange[2])
                    && exchange[1].toLowerCase() === clientAction) clientExchange = headerLine(record);
            }
            if (/^(?:Produced|Consuming) (?:(?:client|server) )?(?:Certificate|CertificateRequest|CertificateVerify|CompressedCertificate)\b/i.test(message)) fullFlight = true;
            const encrypted = message.match(/^(Produced|Consuming) EncryptedExtensions (?:handshake )?message\b/i);
            if (encrypted) {
                if (!serverHello || encrypted[1].toLowerCase() === clientAction) return null;
                encryptedExtensions = headerLine(record);
            }
            const finished = message.match(/^(Produced|Consuming) (?:(client|server) )?Finished handshake message\b/i);
            const alert = readTlsAlert(message, this.rawLines, { rawStart: record.rawStart, bodyEnd: record.bodyEnd,
                tlsVersion: version?.value === 'tlsv1.3' ? 'TLSv1.3' : null });
            if (finished || /^Handshake (?:completed|finished)\b/i.test(message)
                || classifyTlsFailureEvidence(message)?.promotesHandshakeFailure || alert?.isFailure) {
                return evidenceAt(record, finished);
            }
        }
        return evidenceAt();
    }
	
	captureProducedClientCertificateSubject(text) {
	    if (!text) return;

	    if (PRODUCED_CLIENT_CERTIFICATE.test(text)) {
	        this.sawProducedClientCertificate = true;
	        this._captureProducedClientCertificate = true;
	        this._clientCertCaptureBudget = 160;
	    }

	    if (!this._captureProducedClientCertificate || this.clientCertSubject) return;

        const subjectMatch = text.match(/"subject"\s*:\s*"(.*)"\s*,?\s*$/) || text.match(CERT_SUBJECT_VALUE) || (this._legacyRecord && text.match(/^\s*Subject:\s*(.+)$/));
	    if (subjectMatch) {
	        this.clientCertSubject = subjectMatch[1].trim();

            this.clientCertSubjectCn = certificateCommonName(this.clientCertSubject) || this.clientCertSubject;

	        this._captureProducedClientCertificate = false;
	        this._clientCertCaptureBudget = 0;
	        return;
	    }

	    this._clientCertCaptureBudget -= 1;

	    if (this._clientCertCaptureBudget <= 0 || CERT_MESSAGE_END.test(text)) {
	        this._captureProducedClientCertificate = false;
	    }
	}

	captureCertificateRequestAuthorities(text) {
	    if (!text) return;

        if (this._legacyRecord && this._captureCertificateRequest && /^Cert Authorities:/.test(text)) {
            this.sawCertificateAuthoritiesBlock = true;
            this._captureCertificateAuthorities = true;
            return;
        }
        if (this._legacyRecord && this._captureCertificateAuthorities) {
            const authority = text.match(/^<(.+)>$/);
            if (authority) this.addCertificateAuthority(authority[1]);
            else { this._captureCertificateRequest = false; this._captureCertificateAuthorities = false; this.certificateAuthoritiesComplete = true; }
            return;
        }

	    if (CERTIFICATE_REQUEST_MESSAGE.test(text)) {
	        this.sawCertRequest = true;
	        this._captureCertificateRequest = true;
	        this._captureCertificateAuthorities = false;
	        this._certificateRequestCaptureBudget = 250;
	    }

	    if (!this._captureCertificateRequest) return;

	    if (!this._captureCertificateAuthorities) {
	        const startMatch = text.match(CERTIFICATE_AUTHORITIES_START);
	        if (startMatch) {
	            this.sawCertificateAuthoritiesBlock = true;
	            this._captureCertificateAuthorities = true;
	            const afterStart = text.slice(startMatch.index + startMatch[0].length);
	            this.captureCertificateAuthorityLine(afterStart);
	        }
	    } else {
	        this.captureCertificateAuthorityLine(text);
	    }

	    this._certificateRequestCaptureBudget -= 1;
	    if (
	        this._certificateRequestCaptureBudget <= 0 ||
	        (!this._captureCertificateAuthorities && CERT_MESSAGE_END.test(text))
	    ) {
	        this._captureCertificateRequest = false;
	        this._captureCertificateAuthorities = false;
	    }
	}

	captureCertificateAuthorityLine(text) {
	    if (!this._captureCertificateAuthorities || text == null) return;

        let quote = false;
        let escaped = false;
        let closeIdx = -1;
        for (let index = 0; index < text.length; index++) {
            if (escaped) { escaped = false; continue; }
            if (text[index] === '\\') { escaped = true; continue; }
            if (text[index] === '"') quote = !quote;
            if (text[index] === ']' && !quote) { closeIdx = index; break; }
        }
	    const content = closeIdx >= 0 ? text.slice(0, closeIdx) : text;

	    this.addCertificateAuthoritiesFromContent(content);

	    if (closeIdx >= 0) {
            this.certificateAuthoritiesComplete = true;
	        this._captureCertificateAuthorities = false;
	        this._captureCertificateRequest = false;
	        this._certificateRequestCaptureBudget = 0;
	    }
	}

	addCertificateAuthoritiesFromContent(content) {
	    if (!content) return;
        if (!content.trimStart().startsWith('"')) {
            this.addCertificateAuthority(content);
            return;
        }

	    const quoted = Array.from(content.matchAll(/"([^"]+)"/g)).map((m) => m[1]);
	    if (quoted.length) {
	        quoted.forEach((value) => this.addCertificateAuthority(value));
	        return;
	    }

	    this.addCertificateAuthority(content);
	}

	addCertificateAuthority(value) {
	    let normalized = String(value || '').trim();
	    normalized = normalized.replace(/,+$/g, '').trim();
        if (normalized.startsWith('"') && normalized.endsWith('"')) normalized = normalized.slice(1, -1);
	    if (!normalized) return;

	    if (!this.certificateAuthorities.includes(normalized)) {
	        this.certificateAuthorities.push(normalized);
	        this.certificateAuthoritiesRaw = this.certificateAuthorities.join('\n');
	        this.certificateAuthoritiesText = this.certificateAuthorities.join(' | ');
	    }
	}

    addRawLine(line, pl, parseDetails = true) {
        this.rawLines.push(line);
        if (!pl && !parseDetails) return;
        const text = pl?.msg || line;
        if (pl) {
            this._legacyRecord = pl.format === 'legacy';
            this._failureDetails = TLS_DIAGNOSTIC.test(text);
            this._captureProducedClientCertificate = false;
            this._captureCertificateRequest = false;
            this._captureCertificateAuthorities = false;
            if (pl.format === 'legacy' && !isTlsCorrelationAmbiguous(this)) this.correlationQuality = pl.ambiguous ? 'ambiguous-legacy' : 'unscoped-legacy';
        }
        this.captureCertificateRequestAuthorities(pl?.msg || line);

		this.captureProducedClientCertificateSubject(pl?.msg || line);
		
        // highlights
        if ((pl || this._failureDetails) && (TLS_FAILURE_HIGHLIGHT.test(line) || MISSING_SERVER_CERTIFICATE_DIAGNOSTIC.test(text))) {
            this.warningHighlights.push(line);
        }


        if (!pl) return;

        if (pl.thread != null) this.threads.add(pl.thread);
		if (pl.tid) this.tids.add(pl.tid);

        if (pl.epochMillis >= 0) {
            if (this._lastObservedTs != null && pl.epochMillis < this._lastObservedTs) this._reversedClock = true;
            this._lastObservedTs = pl.epochMillis;
            if (pl.epochMillis < this.startTs) {
                this.startTs = pl.epochMillis;
                this.startTsRaw = pl.tsRaw;
            }
            if (pl.epochMillis > this.endTs) {
                this.endTs = pl.epochMillis;
                this.endTsRaw = pl.tsRaw;
            }
        } else this._missingClock = true;

        const msg = pl.msg;
        if (msg.includes('No X.509 cert selected')) this.sawCertificateSelectionHint = true;
    }

    observe(record, event, bodyEnd) {
        const { pl, rawLines } = record;
        const { kind, action, role } = event || {};
        const senderRole = kind === 'clienthello' ? 'client'
            : ['serverhello', 'helloretryrequest', 'encryptedextensions', 'serverkeyexchange', 'certificaterequest'].includes(kind) ? 'server' : role;
        if (senderRole && action) {
            const localRole = action === 'produced' ? senderRole : senderRole === 'client' ? 'server' : 'client';
            if (this.localEndpointRole && this.localEndpointRole !== localRole) {
                this.markCorrelationAmbiguous('Handshake endpoint roles conflict across produced/consumed observations. Records may belong to different connections.');
            } else this.localEndpointRole = localRole;
        }
        if (kind === 'clienthello') {
            this.sawClientHello = true;
            this.initiatedByLocal ||= action === 'produced';
            this.initiatedByPeer ||= action === 'consuming';
        }
        if (kind === 'serverhello') {
            this.sawServerHello = true;
            if (++this._serverHelloCount > 1) this.markCorrelationAmbiguous('Multiple ServerHello observations in one thread group. Records may belong to different connections.');
        }
        if (kind === 'helloretryrequest') {
            if (this.#negotiation.retry) this.markCorrelationAmbiguous('Several HelloRetryRequests occur in one handshake group.');
            this.helloRetryPending = true;
        }
        if (kind === 'certificaterequest') this.sawCertRequest = true;
        if (kind === 'finished') {
            if (!this._legacyRecord) {
                if (this._finishedMessages.has(action)) this.markCorrelationAmbiguous('Repeated Finished observations cannot establish a single connection exchange.');
                this._finishedMessages.add(action);
            }
            this.producedFinished ||= action === 'produced';
            this.consumedFinished ||= action === 'consuming';
        }

        this.#negotiation.observe(record, event, this, bodyEnd);
        if (kind === 'serverhello' || /^Negotiated (?:protocol|TLS) version\b/i.test(pl.msg)) {
            this.tlsVersion = this.#negotiation.protocol().selected.value;
        }
        this.sawHandshakeFinished = Boolean(this.#negotiation.completion);
        const recordLine = record.sourceStart + record.prefixLength - 1;
        const throwable = this._failureDetails ? tlsPrimaryThrowable(rawLines, record.prefixLength, bodyEnd) : null;
        const captureDiagnostic = (text, offset, { message = 'JSSE diagnostic', direction, ...details } = {}) =>
            captureFailureReason(this, text, tlsRecordEvidence(record, message, direction, offset),
                { closing: this.#negotiation.closing, transportAlert: this._transportAlert, recordLine, ...details });
        const header = captureDiagnostic(pl.msg, record.prefixLength - 1, { throwable });
        if (this._failureDetails) {
            for (let offset = record.prefixLength; offset < bodyEnd; offset++) {
                const nested = rawLines[offset].match(/^\s*(Suppressed|Caused by):/)?.[1].toLowerCase();
                captureDiagnostic(rawLines[offset], offset, { ...(offset === throwable?.offset ? { primary: true } : {}),
                    ...(nested ? { relation: nested === 'suppressed' ? 'suppressed' : 'cause' } : {}) });
            }
        }
        const alert = readTlsAlert(pl.msg, rawLines, { tlsVersion: this.tlsVersion, bodyEnd });
        const sent = alert?.reason && captureDiagnostic(alert.reason, record.prefixLength - 1, { message: 'Alert',
            direction: ['Consumed', 'Received'].includes(alert.action) ? 'peer-to-local' : 'local-to-peer' });
        // The alert JSSE sends for a socket error follows directly. Any other record ends the relation.
        if (header?.phase === 'post-handshake' && !header.consequence) {
            this._transportAlert = tlsFatalAlert(pl.msg) ?? (/\bhandling exception: /i.test(pl.msg) ? 'unexpected_message' : null);
        } else if (!(header ?? sent)?.consequence && !TRANSPORT_FOLLOW_UP.test(pl.msg)) this._transportAlert = null;
    }

    continuesRetry(clientHello) {
        return this.helloRetryPending && this.#negotiation.continuesRetry(clientHello);
    }

    markCorrelationAmbiguous(reason, quality = this._legacyRecord ? 'ambiguous-legacy' : 'ambiguous-thread') {
        this.correlationQuality = quality;
        if (!this.correlationWarnings.includes(reason)) this.correlationWarnings.push(reason);
    }

    finalizeSummary(source) {
        this.negotiation = this.#negotiation.summarize(this, source);
        this.tlsVersion = this.negotiation.protocol?.selected.value ?? null;
        this.negotiatedCipherSuite = this.negotiation.cipherSuite?.value?.name ?? null;
        this.cipherSuite = this.negotiatedCipherSuite;
        this.handshakeCompletionLine = this.negotiation.handshake.status === 'ambiguous'
            ? null : this.#negotiation.completion?.evidence.at(-1)?.startLine ?? null;
        const transportFailure = summarizeTlsTransportFailure(this.failureReason, {
            sawClientHello: this.sawClientHello,
            sawServerHello: this.sawServerHello,
        });
        if (transportFailure) this.failureReason = transportFailure;

        this.outcome = this.negotiation.handshake.status === 'completed' ? 'success'
            : this.negotiation.handshake.status === 'failed' ? 'failure' : 'unknown';


        if (this.outcome === 'unknown') {
            if (this.failureEvidence.some(evidence => evidence.key === 'socket_timeout')) {
                this.outcomeDetail = 'A socket timeout was observed, but no final TLS outcome was captured. A read timeout can be retried; inspect subsequent records for completion or a terminal error.';
            } else if (this.sawClientHello && this.tlsVersion && !this.failureReason && !this.sawHandshakeFinished) {
				this.outcomeDetail =
				    `Handshake started, but no final outcome was captured. ClientHello and ${this.tlsVersion} were observed, but the log does not show handshake completion or a fatal error.`;
            } else if (this.sawClientHello && !this.failureReason) {
                this.outcomeDetail =
                    'Handshake started, but no final success or failure was captured in the available log lines.';
            }
        }

        if (this.outcome === 'success' && this.negotiation.handshake.postHandshakeIssues.some(issue => issue.key === 'connection_reset')) {
            this.outcomeDetail = 'The connection was interrupted after the local handshake completed.';
            // A TLS 1.3 client completes before the server has checked its Finished
            // message and certificate. A session ticket or key update shows acceptance.
            if (this.tlsVersion === 'TLSv1.3' && this.localEndpointRole === 'client' && !this.observedRecords.some(record =>
                record.action === 'consuming' && ['newsessionticket', 'keyupdate'].includes(record.handshakeKind))) {
                this.outcomeDetail += ' No later handshake message from the server was captured. In TLS 1.3 the server can still reject the handshake at this point, for example because of the client certificate. Check the server log.';
            }
        }

        this.direction = deriveTlsDirection({
            initiatedByLocal: this.initiatedByLocal,
            initiatedByPeer: this.initiatedByPeer,
        });
        this.sni = this.negotiation.scope.sni.value;
        this.peerHost = this.negotiation.scope.peerHost.value;
        this.peerHostSource = this.peerHost ? 'explicit' : this.direction === 'outbound' && this.sni ? 'outbound-sni' : null;
        this.peerHost = resolveTlsPeerHost({
            peerHost: this.peerHost,
            sni: this.sni,
            direction: this.direction,
        });

        this.threadCount = this.tids.size || this.threads.size || null;
		this.tidDisplay = this.tids.size > 0 ? Array.from(this.tids).join(', ') : '—';
        this.warnCount = this.warningHighlights.length + this.correlationWarnings.length;
		this.lineCount = this.rawLines.length;

        if (isTlsCorrelationAmbiguous(this)) {
            this.outcome = 'unknown';
            this.direction = 'unknown';
            this.tlsVersion = null;
            this.cipherSuite = null;
            this.peerHost = null;
            this.peerHostSource = null;
            this.sni = null;
            this.failureReason = null;
            this.clientCertSubject = null;
            this.clientCertSubjectCn = null;
            this.certificateAuthorities = [];
            this.certificateAuthoritiesRaw = null;
            this.certificateAuthoritiesText = null;
            this.certificateAuthoritiesComplete = false;
            this.clientCertificateEmpty = false;
            this.sawHandshakeFinished = false;
            this.outcomeDetail = this.correlationQuality === 'ambiguous-thread'
                ? 'Conflicting handshake observations on one JVM thread cannot be attributed to a single connection. Inspect the raw records; outcome and negotiated/certificate facts remain unknown.'
                : 'Unresolved or interleaved legacy handshakes have no reliable connection identity for their bodies. Inspect the raw records; outcomes remain unknown.';
        }
        this.timeQuality = this._missingClock ? 'unavailable' : this._reversedClock ? 'reversed' : 'reliable';
        this.durationMs =
            this.timeQuality === 'reliable' && this.startTs !== Number.MAX_SAFE_INTEGER && this.endTs !== Number.MIN_SAFE_INTEGER
                ? Math.max(0, this.endTs - this.startTs)
                : -1;
    }
}

export function splitIntoInteractionsFromLines(lines, { sourceId = 'source:0', sourceName = null, records = readTlsRecords(lines) } = {}) {
    const result = [];
    const currentByThread = new Map();
    const orphanBefore = new Map();
    // Resolve a tentative isolated-record boundary before the next boundary
    // or finalization, so uncertainty cannot be lost across several groups.
    const reconcileOrphan = interaction => {
        const prior = orphanBefore.get(interaction);
        if (!prior) return;
        orphanBefore.delete(interaction);
        const evidence = interaction.freshHandshakeEvidence();
        if (evidence) {
            interaction.orphanBoundaryEvidence = evidence;
            return;
        }
        const warning = 'An isolated ClientKeyExchange precedes this ClientHello without sufficient fresh protocol-specific handshake evidence; later records may belong to the earlier connection.';
        prior.markCorrelationAmbiguous(warning);
        interaction.markCorrelationAmbiguous(warning);
    };
    const finish = key => {
        const interaction = currentByThread.get(key);
        if (interaction) reconcileOrphan(interaction);
        if (interaction?.isRealHandshakeInteraction()) result.push(interaction);
        currentByThread.delete(key);
    };
    for (const record of records) {
        const pl = record.pl;
        const bodyEnd = tlsRecordBodyEnd(record.rawLines, { format: pl.format, message: pl.msg, prefixLength: record.prefixLength });
        const event = readTlsHandshakeRecord(record, bodyEnd);
        const key = pl.tid ? 'tid:' + pl.tid.toUpperCase() : 'legacy';
        let current = currentByThread.get(key);
        const clientHello = event?.kind === 'clienthello';
        let boundaryWarning = null;
        let isolatedPredecessor = null;
        if (clientHello && current?.hasAnyContent()) {
            if (current.sawClientHello && current.continuesRetry(event) && !current.sawHandshakeFinished && !current.failureReason) current.helloRetryPending = false;
            else {
                reconcileOrphan(current);
                // A JVM thread is not a connection ID. A new ClientHello cannot
                // retire an unfinished handshake or make its later records attributable.
                if (current.hasHandshakeContext()
                    && (isTlsCorrelationAmbiguous(current) || (!current.sawHandshakeFinished && !current.failureReason))) {
                    boundaryWarning = pl.format === 'legacy'
                        ? 'A new legacy ClientHello follows an unresolved handshake; subsequent records have no reliable connection identity.'
                        : 'A new ClientHello shares a JVM thread with an unresolved handshake; subsequent records have no reliable connection identity.';
                    current.markCorrelationAmbiguous(boundaryWarning);
                } else if (!current.hasHandshakeContext() && current.hasIsolatedClientKeyExchange()) {
                    isolatedPredecessor = current;
                }
                finish(key);
                current = null;
            }
        }
        if (!current) { current = new Interaction(); currentByThread.set(key, current); }
        if (!pl.tid && pl.format !== 'legacy') {
            current.markCorrelationAmbiguous('A JSSE thread identifier is missing. Records cannot be attributed reliably.');
        }
        if (isolatedPredecessor) orphanBefore.set(current, isolatedPredecessor);
        if (boundaryWarning) current.markCorrelationAmbiguous(boundaryWarning, pl.format === 'legacy' ? 'ambiguous-legacy' : 'ambiguous-thread');
        const rawStart = current.rawLines.length;
        current.observedRecords.push({
            message: pl.msg, epochMillis: pl.epochMillis, tsRaw: pl.tsRaw,
            format: pl.format, prefixLength: record.prefixLength, rawStart,
            rawEnd: rawStart + record.rawLines.length, bodyEnd: rawStart + bodyEnd,
            sourceStart: record.sourceStart,
            handshakeKind: event?.kind,
            action: event?.action,
            ...(event?.selectedVersions?.length ? { selectedVersions: event.selectedVersions } : {}),
        });
        current.addRawLine(record.rawLines[0], pl);
        for (let i = 1; i < record.rawLines.length; i++) {
            // Expanded headers are metadata; the actual message is already processed.
            current.addRawLine(record.rawLines[i], null, i >= record.prefixLength && i < bodyEnd);
        }
        if (PRODUCED_CLIENT_CERTIFICATE.test(pl.msg)
            && /"certificate_list"\s*:\s*\[\s*\]/.test(record.rawLines.slice(0, bodyEnd).join('\n'))) current.clientCertificateEmpty = true;
        current.observe(record, event, bodyEnd);
    }
    for (const key of currentByThread.keys()) finish(key);
    // Groups finish in a different order than they start. Number them by first record.
    result.sort((left, right) => left.observedRecords[0].sourceStart - right.observedRecords[0].sourceStart);
    result.forEach((interaction, index) => {
        interaction.id = index + 1;
        interaction.finalizeSummary({ sourceId, sourceName });
    });
    return result;
}

export function analyzeTlsLog(text, { sourceId = 'source:0', sourceName = null } = {}) {
    const lines = String(text ?? '').replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
    const records = readTlsRecords(lines);
    const source = { sourceId, sourceName };
    const runtime = readTlsRuntime(lines.slice(0, records.length ? records[0].sourceStart - 1 : lines.length), source);
    const interactions = splitIntoInteractionsFromLines(lines, { ...source, records });
    const warnings = [];
    if (!interactions.length) warnings.push(runtime.hasMetadata
        ? 'Java metadata was reported. No SunJSSE handshake was captured to establish an actual TLS selection.'
        : 'No recognizable SunJSSE handshake or TLS failure was found. Use javax.net.debug=ssl,handshake; custom logging formats may need conversion.');
    if (interactions.some(item => item.correlationQuality === 'ambiguous-legacy')) warnings.push('Unresolved or interleaved legacy handshake bodies cannot be assigned reliably. Results remain unknown; capture each connection separately.');
    if (interactions.some(item => item.correlationQuality === 'ambiguous-thread')) warnings.push('Conflicting handshake records share a JVM thread. Their connection identity is ambiguous; outcomes remain unknown. Capture the connections separately.');
    if (interactions.some(item => item.negotiation.protocol?.selected.status === 'inconsistent')) {
        warnings.push('Conflicting negotiated protocol evidence was found. Inspect the sources for the affected interaction.');
    }
    return { interactions, warnings, runtime, status: !interactions.length && !runtime.hasMetadata ? 'unsupported' : warnings.length ? 'partial' : 'success' };
}
