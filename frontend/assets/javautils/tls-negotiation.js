import { isTlsCorrelationAmbiguous, isTlsTransportException } from './tls-core.js';
import { tlsPrimaryThrowable, TLS_DIAGNOSTIC } from './tls-log-records.js';
import { normalizeTlsVersion, tlsRecordEvidence } from './tls-negotiation-records.js';

// Exact names/aliases only. In particular, obsolete Kyber draft groups
// (RFC 10024 §7.4) are not aliases for the standardized ML-KEM groups.
const groups = new Map([
    ['x25519', 'X25519'],
    ['x448', 'X448'],
    ['secp256r1', 'ECDHE P-256', null, ['p-256', 'prime256v1']],
    ['secp384r1', 'ECDHE P-384', null, ['p-384']],
    ['secp521r1', 'ECDHE P-521', null, ['p-521']],
    // Older curves in the SunJSSE registry. Current JDKs disable most of them.
    ...['secp256k1', ...['k1', 'r1'].flatMap(kind => ['secp192', 'secp224', 'secp160', 'sect163', 'sect233', 'sect283', 'sect409', 'sect571']
        .map(curve => curve + kind)), 'secp160r2', 'sect163r2', 'sect193r1', 'sect193r2', 'sect239k1'].map(name => [name, `ECDHE ${name}`]),
    ...[2048, 3072, 4096, 6144, 8192].map(bits => [`ffdhe${bits}`, `FFDHE ${bits}`]),
    // A JDK without ML-KEM support logs a peer's hybrid offer by IANA code point.
    ['X25519MLKEM768', 'X25519', 'ML-KEM-768', ['UNDEFINED-NAMED-GROUP(4588)']],
    ['SecP256r1MLKEM768', 'ECDHE P-256', 'ML-KEM-768', ['UNDEFINED-NAMED-GROUP(4587)']],
    ['SecP384r1MLKEM1024', 'ECDHE P-384', 'ML-KEM-1024', ['UNDEFINED-NAMED-GROUP(4589)']],
].flatMap(([name, classical, postQuantum = null, aliases = []]) => [name, ...aliases].map(alias =>
    [alias.toLowerCase(), Object.freeze({ name, classical, postQuantum, classification: postQuantum ? 'hybrid' : 'classical' })])));

const group = value => groups.get(value.toLowerCase()) ||
    { name: value, classical: null, postQuantum: null, classification: 'unknown' };
const TLS13_CIPHERS = Object.freeze({
    TLS_AES_128_GCM_SHA256: ['AES-128-GCM', 'SHA-256'],
    TLS_AES_256_GCM_SHA384: ['AES-256-GCM', 'SHA-384'],
    TLS_CHACHA20_POLY1305_SHA256: ['ChaCha20-Poly1305', 'SHA-256'],
    TLS_AES_128_CCM_SHA256: ['AES-128-CCM', 'SHA-256'],
    TLS_AES_128_CCM_8_SHA256: ['AES-128-CCM-8', 'SHA-256'],
});
const legacyTraffic = Object.freeze({
    AES_128_GCM: 'AES-128-GCM', AES_256_GCM: 'AES-256-GCM',
    AES_128_CBC: 'AES-128-CBC', AES_256_CBC: 'AES-256-CBC',
    CHACHA20_POLY1305: 'ChaCha20-Poly1305', '3DES_EDE_CBC': '3DES-EDE-CBC',
});

function cipher(value) {
    const name = value.match(/^(?:TLS|SSL)_[a-z0-9_]+/i)?.[0].toUpperCase();
    if (!name || name === 'SSL_NULL_WITH_NULL_NULL' || name === 'TLS_NULL_WITH_NULL_NULL') return null;
    const [encryption, keyScheduleHash] = TLS13_CIPHERS[name] || [];
    const legacy = name.match(/_WITH_(.+?)_(?:SHA(?:256|384)?|MD5)$/)?.[1];
    return { name, encryption: encryption || legacyTraffic[legacy] || null, keyScheduleHash: keyScheduleHash || null };
}

// Before TLS 1.3 the suite name states the key exchange. This holds for a full
// handshake only: a resumed session keeps the suite without repeating the exchange.
function legacyKeyExchange(name) {
    const exchange = name?.match(/^(?:TLS|SSL)_(.+?)_WITH_/)?.[1];
    return exchange === 'RSA' ? 'static-rsa' : /^DHE_/.test(exchange) ? 'dhe' : /^ECDHE_/.test(exchange) ? 'ecdhe' : null;
}

function signature(value) {
    const scheme = value.toLowerCase().replace(/\s*\(0x[0-9a-f]+\)$/, '');
    const types = [
        // TLS scheme names, plus the JCA names (SHA512withRSA) that JDK 8 prints.
        [/^(?:rsa_pss_(?:rsae|pss)_sha(?:256|384|512)|rsassa-pss)$/, 'RSA-PSS', 'classical'],
        [/^(?:rsa_pkcs1_sha(?:1|224|256|384|512)|rsa_(?:sha224|md5)|(?:sha(?:1|224|256|384|512)|md5)withrsa)$/, 'RSA PKCS#1', 'classical'],
        [/^(?:ecdsa_(?:secp256r1_sha256|secp384r1_sha384|secp521r1_sha512|sha1|sha224)|sha(?:1|224|256|384|512)withecdsa)$/, 'ECDSA', 'classical'],
        [/^ed(?:25519|448)$/, 'EdDSA', 'classical'],
        [/^(?:dsa_sha(?:1|224|256|384|512)|sha(?:1|224|256|384|512)withdsa)$/, 'DSA', 'classical'],
        [/^mldsa(44|65|87)$/, 'ML-DSA', 'post-quantum'],
        [/^ml_dsa_(44|65|87)$/, 'ML-DSA', 'post-quantum'],
    ];
    const [, family = null, classification = 'unknown'] = types.find(([pattern]) => pattern.test(scheme)) || [];
    // JCA names keep the casing of the log; TLS scheme names are lower case.
    return { scheme: scheme.includes('with') ? value.trim() : scheme, family, classification };
}

export function tlsFact(status, value = null, evidence = []) {
    return { status, value, evidence: evidence.filter(Boolean) };
}

const withBasis = (fact, basis) => ({ ...fact, basis });

export function agreeTlsObservations(observations = [], read = value => value, key = value => JSON.stringify(value)) {
    const items = observations.filter(Boolean);
    if (!items.length) return tlsFact('missing');
    const evidence = items.map(item => item.evidence);
    const values = items.map(item => read(item.value)).filter(value => value != null);
    const unique = [...new Map(values.map(value => [key(value), value])).values()];
    if (!unique.length) return tlsFact('unknown', null, evidence);
    if (unique.length > 1 || values.length !== items.length) {
        return { ...tlsFact('inconsistent', null, evidence), candidates: unique };
    }
    return tlsFact('observed', unique[0], evidence);
}

function project(observation, read = value => value) {
    return agreeTlsObservations([observation], read);
}

function pskIndex(value) {
    if (!/^(?:[0-9]+|0x[0-9a-f]+)$/i.test(value)) return null;
    const index = Number(value);
    return index <= 65535 ? index : null;
}

const opposite = role => ({ client: 'server', server: 'client' })[role] || null;
const PRE13 = /^(?:SSLv3|TLSv1(?:\.[012])?)$/;
const KEY_LIMIT = /^KeyLimit (read|write) side:\s*algorithm\s*=\s*\S+:KEYUPDATE(?:\s+countdown value\s*=\s*\d+)?\s*$/i;
const HANDSHAKE_COMPLETED = /^(?:Handshake (?:completed|finished)(?: successfully)?[.!]?|HandshakeCompletedEvent (?:fired|received)|(?:SSLEngine )?HandshakeStatus\s*[:=]\s*FINISHED)\s*$/i;
const CLOSING = /^(?:duplex close of SSLSocket|close (?:the SSL connection|(?:inbound|outbound) of SSLSocket|the underlying socket)|(?:SSLSocket )?duplex close failed|input stream close depletion failed|(?:READ|WRITE):.*\balert\(close_notify\))/i;
const HOSTNAME_REJECTED = /No subject alternative (?:DNS name|names? matching IP address)|No name matching|Hostname\s+\S+\s+not verified|No subject alternative names present/i;
const TRUST_REJECTED = /PKIX path (?:building|validation) failed|unable to find valid certification path|(?:trustAnchors|trust anchors).*(?:non-empty|empty)|No trusted certificate found|Certificate(?:Expired|NotYetValid|Revoked)Exception|Algorithm constraints check failed/i;

// JSSE repeats one socket error: when it handles the exception, in its Fatal
// record and when it cannot send an alert. Each record also has a header and a
// throwable. List each cause once, at its first and most specific source line.
// A suppressed or nested exception with another text is a cause of its own.
function distinctIssues(items) {
    const described = new Set(items.filter(item => item.primary).map(item => item.recordLine));
    const byCause = new Map();
    for (const { key, text, evidence, recordLine, relation, consequence } of items) {
        if (consequence || (evidence.startLine === recordLine && described.has(recordLine))) continue;
        const cause = text.toLowerCase().replace(/^fatal\s*\([^)]*\):\s*/, '').replace(/^[\w.$]+exception:\s*/, '').replace(/ by peer\b.*$/, '').trim();
        if (!byCause.has(cause)) byCause.set(cause, { key, text, evidence, ...(relation ? { relation } : {}) });
    }
    return [...byCause.values()];
}

// SSLSocket reads application records only on a negotiated connection. The I/O error
// must come from that read itself: no handshake message is processed or sent above it,
// and no other TLS socket reads through it.
function isApplicationRead(throwable) {
    if (!isTlsTransportException(throwable)) return false;
    const frames = throwable.frames.flatMap(frame => frame.match(/^(?:java\.base(?:@[^/]+)?\/)?sun\.security\.ssl\.(.+)$/)?.[1] ?? []);
    const read = frames.indexOf('SSLSocketImpl.readApplicationRecord');
    const callers = frames.slice(read + 1).filter(frame => !/^SSLSocketImpl\.access\$\d+$/.test(frame));
    return read >= 0 && callers.length > 0 && callers.every(frame => /^SSLSocketImpl\$AppInputStream\.\w+$/.test(frame))
        && frames.slice(0, read).every(frame => /^(?:SSLSocketInputRecord\.\w+|SSLTransport\.decode|SSLSocketImpl\.decode)$/.test(frame));
}

function recordLabel(event, record) {
    return event?.evidence.message || (record.pl.format === 'legacy' ? 'Legacy JSSE diagnostic' : 'JSSE diagnostic');
}

function groupFact(observations = []) {
    return agreeTlsObservations(observations, group, item => item.name.toLowerCase());
}

function signatureFact(observations = [], message = 'CertificateVerify') {
    const fact = agreeTlsObservations(observations, signature);
    return fact.status === 'observed' ? { ...fact, value: { ...fact.value, message } } : fact;
}

function observationFromMatch(record, match, name, direction) {
    return match && { value: match[1].trim(), evidence: tlsRecordEvidence(record, name, direction, undefined, match[1]) };
}

function certificateFacts(event) {
    if (!event) return tlsFact('missing');
    const certificates = (event.certificates || []).map(item => ({
        subject: project(item.subject),
        issuer: project(item.issuer),
        publicKey: project(item['subject public key']),
        signature: project(item['signature algorithm']),
        validFrom: project(item['not before']),
        validUntil: project(item['not after']),
        names: project(item.names),
    }));
    return tlsFact(certificates.length || event.empty ? 'observed' : 'unknown',
        { certificates, coverage: event.complete ? 'complete-message' : 'partial-message' }, [event.evidence]);
}

function collectValidation(record, bodyEnd) {
    const { pl, rawLines } = record;
    const diagnostics = [{ text: pl.msg, offset: record.prefixLength - 1 }];
    if (TLS_DIAGNOSTIC.test(pl.msg)) {
        for (let offset = record.prefixLength; offset < bodyEnd; offset++) {
            diagnostics.push({ text: rawLines[offset], offset });
        }
    }
    const observation = (value, message, offset) => ({ value, evidence: tlsRecordEvidence(record, message, undefined, offset) });
    const trust = [], hostname = [];
    for (const { text, offset } of diagnostics) {
        if (/^\s*(?:Ignore|Skipping|Suppressed)\b/i.test(text)) continue;
        if (HOSTNAME_REJECTED.test(text)) hostname.push(observation('rejected', 'Endpoint identification', offset));
        if (TRUST_REJECTED.test(text)) trust.push(observation('rejected', 'Certificate validation', offset));
    }
    if (/^(?:Endpoint identification|Hostname verification) (?:succeeded|passed)(?:\s*[:.(]|$)/i.test(pl.msg)) {
        hostname.push(observation('accepted', 'Endpoint identification', undefined));
    }
    return { trust, hostname };
}

// A single collector per correlation group. The parser owns its boundaries;
// this collector only receives records already assigned to that group.
export class TlsNegotiation {
    clientHellos = [];
    retry = null;
    serverHello = null;
    explicitVersions = [];
    explicitCiphers = [];
    encryptedExtensions = null;
    serverKeyExchange = null;
    clientKeyExchange = null;
    certificates = {};
    signatures = {};
    finished = [];
    cipherChanges = {};
    completion = null;
    trust = [];
    hostname = [];
    trustAnchor = null;
    peerHosts = [];
    remoteAddresses = [];
    connectionIds = [];
    roleEvidence = null;
    serverNames = [];
    resumed = null;
    earlyPayload = [];
    ignoredExtensions = [];
    closing = false;
    legacy = false;

    observe(record, event, interaction, bodyEnd) {
        const { msg, src, format } = record.pl;
        const kind = event?.kind;
        const localRole = interaction.localEndpointRole;
        this.legacy ||= format === 'legacy';
        const asRecord = (value, message, direction) => observationFromMatch(record, value, message, direction);
        const version = asRecord(msg.match(/^Negotiated (?:protocol|TLS) version\s*[:=]?\s+"?((?:TLS|SSL)v?\s*\d(?:\.\d)?)"?(?=\s|$)/i), 'Negotiated protocol version');
        if (version) this.explicitVersions.push(version);
        const suite = asRecord(msg.match(/^Negotiated cipher suite\s*[:=]?\s+"?((?:TLS|SSL)_[a-z0-9_]+)/i), 'Negotiated cipher suite');
        if (suite) this.explicitCiphers.push(suite);

        if (kind === 'clienthello') this.clientHellos.push(event);
        if (kind === 'helloretryrequest') this.retry = event;
        if (kind === 'serverhello') {
            this.serverHello = event;
            if (this.differsFromRetry(event.selectedGroups)) interaction.markCorrelationAmbiguous(
                'The ServerHello selects another group than the HelloRetryRequest asked for. Records may belong to different connections.');
        }
        if (kind === 'encryptedextensions' && !this.completion) {
            if (this.encryptedExtensions) interaction.markCorrelationAmbiguous('Several EncryptedExtensions messages precede completion in one thread group.');
            else this.encryptedExtensions = event;
        }
        if (kind === 'serverkeyexchange' && !this.completion) {
            if (this.serverKeyExchange) interaction.markCorrelationAmbiguous('Several ServerKeyExchange messages precede completion in one thread group.');
            else this.serverKeyExchange = event;
        }
        if (kind === 'clientkeyexchange' && !this.completion) this.clientKeyExchange ||= event;
        // A resumed session repeats neither certificates nor the key exchange.
        if (!this.completion && (['certificate', 'certificaterequest', 'certificateverify', 'serverkeyexchange', 'clientkeyexchange'].includes(kind)
            || /^(?:Produced|Consuming) ServerHelloDone\b/i.test(msg))) this.fullHandshake = true;
        if (kind === 'changecipherspec' && /^ChangeCipherSpec\.java:/i.test(src || '')) this.cipherChanges[event.action] = event.evidence;
        if (kind === 'finished') this.finished.push({ ...event, caller: src, cipherChange: this.cipherChanges[event.action] });
        if (localRole && !this.roleEvidence && event) this.roleEvidence = event.evidence;
        if (event?.sni) this.serverNames.push(event.sni);
        const sniDiagnostic = asRecord(msg.match(/^server_name\s*:\s*([a-z0-9.-]+)\s*$/i)
            || msg.match(/^extension\s+server_name,\s*type\s*=\s*host_name\s*\(\d+\)\s*,\s*value\s*=\s*([a-z0-9.-]+)\s*$/i), 'Reported SNI');
        if (sniDiagnostic) this.serverNames.push(sniDiagnostic);

        const sender = event?.role || (event?.action === 'produced' ? localRole : event?.action === 'consuming' ? opposite(localRole) : null);
        if (sender && !this.completion && (kind === 'certificate' || kind === 'certificateverify')) {
            const observations = kind === 'certificate' ? this.certificates : this.signatures;
            if (observations[sender]) interaction.markCorrelationAmbiguous(
                'Multiple certificate or signature messages from the same endpoint precede confirmed completion.');
            else observations[sender] = event;
        }
        if (/^Found trusted certificate(?:\s*\(|:|$)/i.test(msg)
            && (/^X509TrustManagerImpl\.java:/i.test(src || '') || src === 'null:-1' || format === 'legacy')
            && this.certificates[opposite(localRole)]?.certificates?.length) {
            const evidence = tlsRecordEvidence(record, 'Trust manager selected an anchor');
            this.trust.push({ value: 'anchor-observed', evidence });
            this.trustAnchor = { peer: opposite(localRole), evidence };
        }
        const { trust, hostname } = collectValidation(record, bodyEnd);
        this.trust.push(...trust);
        this.hostname.push(...hostname);

        const host = asRecord(msg.match(/^(?:Fatal\s*\([A-Z_]+\)\s*:\s*)?peer host\s*:\s*(\S+)\s*$/i), 'Reported peer host');
        const address = asRecord(msg.match(/^(?:peer|remote) address\s*[:=]\s*(\S+)\s*$/i), 'Reported remote address');
        const id = asRecord(msg.match(/^connection(?: id|_id)\s*[:=]\s*([^\s]{1,256})\s*$/i), 'Reported connection ID');
        if (host) this.peerHosts.push(host);
        if (address) this.remoteAddresses.push(address);
        if (id) this.connectionIds.push(id);
        if ((host && this.peerHosts.some(item => item.value.toLowerCase() !== host.value.toLowerCase()))
            || (address && this.remoteAddresses.some(item => item.value.toLowerCase() !== address.value.toLowerCase()))) {
            interaction.markCorrelationAmbiguous('Several peer endpoints were reported in one thread group. Their handshake records cannot be attributed to one connection.');
        }
        if (id && this.connectionIds.some(item => item.value !== id.value)) {
            interaction.markCorrelationAmbiguous('Several connection IDs were reported in one thread group.');
        }

        if (!this.completion && /^Resuming session\s*:/i.test(msg) && /^PreSharedKeyExtension\.java:/i.test(src || '')) {
            this.resumed = { value: 'resumption', evidence: tlsRecordEvidence(record, 'JSSE resumed session') };
        }
        if (!this.completion && /^Session not resumed\b/i.test(msg)) this.resumptionRejected = true;
        const early = msg.match(/^(Produced|Consuming|Sent|Received|Read|Wrote)\s+(?:early[ _-]data|0-RTT data)(?:\s*[:(]|$)/i);
        if (early) this.earlyPayload.push(tlsRecordEvidence(record, 'Early data',
            /^(?:consuming|received|read)$/i.test(early[1]) ? 'peer-to-local' : 'local-to-peer'));
        if (kind === 'endofearlydata') this.endOfEarlyData = event.evidence;
        if (/^Ignore impact of unsupported extension\s*:/i.test(msg)) {
            const warning = msg.match(/:\s*([a-z0-9_]+)\s*$/i);
            if (warning && this.ignoredExtensions.length < 24) {
                this.ignoredExtensions.push({ extension: warning[1], phase: this.completion ? 'after-completion'
                    : this.encryptedExtensions ? 'encrypted-extensions' : this.serverHello ? 'server-hello'
                        : this.retry ? 'retry' : this.clientHellos.length ? 'client-hello' : 'before-client-hello',
                evidence: tlsRecordEvidence(record, 'Extension processing diagnostic') });
            }
        }
        if (!this.completion && !interaction.failureReason && !isTlsCorrelationAmbiguous(interaction) && !this.closing) {
            this.completion = this.confirmCompletion(record, event, localRole, bodyEnd);
        }
        this.closing ||= CLOSING.test(msg);
    }

    protocol() {
        const server = this.serverHello;
        const legacy = agreeTlsObservations(server?.legacyVersions, normalizeTlsVersion);
        const selected = server?.selectedVersions || [];
        const cipherNames = (server?.cipherSuites || []).map(item => cipher(item.value)?.name);
        const tls13Form = selected.length || server?.hasKeyShare || server?.selectedPsk?.some(item => pskIndex(item.value) != null)
            || cipherNames.some(name => TLS13_CIPHERS[name]);
        const explicitTls13 = this.explicitVersions.some(item => normalizeTlsVersion(item.value) === 'TLSv1.3');
        // A complete ServerHello with a legacy suite is independent version
        // evidence, even when a later diagnostic claims TLS 1.3.
        const legacySelection = server?.complete && !tls13Form
            && (cipherNames.some(name => name?.includes('_WITH_')) || !explicitTls13);
        const selectedVersion = agreeTlsObservations([...selected, ...this.explicitVersions,
            ...(legacySelection ? server.legacyVersions.filter(item => PRE13.test(normalizeTlsVersion(item.value))) : [])],
        normalizeTlsVersion);
        return { selected: selectedVersion, legacy,
            legacyCompatibility: selectedVersion.value === 'TLSv1.3' && legacy.value === 'TLSv1.2' };
    }

    // Whether a group differs from the one that HelloRetryRequest asked for. Unknown when either is missing.
    differsFromRetry(observations) {
        const names = (items = []) => items.map(item => group(item.value).name.toLowerCase());
        const requested = names(this.retry?.retryGroups), actual = names(observations || []);
        return requested.length > 0 && actual.length > 0 && !actual.some(name => requested.includes(name));
    }

    // RFC 8446 section 4.1.2: the client repeats its ClientHello after HelloRetryRequest. Random,
    // session ID and server name stay the same, and the key share is for the requested group.
    // Missing fields do not contradict the retry; a different value does.
    continuesRetry(hello) {
        const first = this.clientHellos[0];
        const same = key => {
            const [before, after] = [first, hello].map(item => item?.[key]?.value.replace(/\s/g, '').toLowerCase());
            return !before || !after || before === after;
        };
        return ['random', 'sessionId', 'sni'].every(same) && !this.differsFromRetry(hello.shares);
    }

    confirmCompletion(record, event, localRole, bodyEnd) {
        const { msg, src, format } = record.pl;
        if (HANDSHAKE_COMPLETED.test(msg)) return { basis: 'explicit-completion',
            evidence: [tlsRecordEvidence(record, 'Handshake completion')] };

        const protocol = this.protocol().selected;
        if (this.finished.length !== 2 || !this.serverHello || !protocol.value) return null;
        const [first, last] = this.finished;
        const actions = [first.action, last.action];
        if (actions.some(action => !action) || actions[0] === actions[1] || !localRole) return null;
        const basisAt = basis => ({ basis, evidence: [first.evidence, last.evidence, tlsRecordEvidence(record, recordLabel(event, record))] });
        if (protocol.value === 'TLSv1.3') {
            // These key installations occur after server Finished verification
            // and client Finished production/verification respectively.
            if (!this.encryptedExtensions || first.evidence.startLine < this.encryptedExtensions.evidence.startLine
                || !this.finished.every(item => item.hasVerifyBody)) return null;
            const serverAction = localRole === 'server' ? 'produced' : 'consuming';
            if (first.action !== serverAction || (first.role && first.role !== 'server') || (last.role && last.role !== 'client')) return null;
            const limit = msg.match(KEY_LIMIT)?.[1]?.toLowerCase();
            if (limit === (localRole === 'client' ? 'write' : 'read') && (/^SSLCipher\.java:/i.test(src || '') || src === 'null:-1')) {
                return basisAt('tls13-application-keys');
            }
            if (event?.kind === 'newsessionticket' && event.action === serverAction) return basisAt('tls13-post-handshake-ticket');
            if (event?.kind === 'keyupdate') return basisAt('tls13-post-handshake-key-update');
            return null;
        }
        if (!PRE13.test(protocol.value) || this.encryptedExtensions) return null;
        if (format === 'legacy' && /^%% Cached (?:client|server) session:/i.test(msg)) return basisAt('legacy-cached-session');
        const application = msg.match(/\b(?:READ|WRITE):\s*((?:TLS|SSL)v[0-9.]+)\s+application[ _]data,\s*length\s*=\s*(\d+)\s*$/i);
        if (application && normalizeTlsVersion(application[1]) === protocol.value && Number(application[2]) > 0) {
            return basisAt('legacy-protected-application-record');
        }
        // Some SunJSSE captures have no record logging. The pre-TLS 1.3
        // consumer logs Finished after the verify_data check, and only after
        // processing ChangeCipherSpec. When the peer's Finished ends the
        // exchange, the local side is done at that record.
        const validatedFlight = this.finished.every(item => /^Finished\.java:/i.test(item.caller || '')
            && item.hasVerifyBody && item.cipherChange && item.role);
        if (validatedFlight && last.action === 'consuming' && first.role === localRole && last.role === opposite(localRole)) {
            return { basis: 'legacy-peer-finished-verified', evidence: [first.cipherChange, first.evidence, last.cipherChange, last.evidence] };
        }
        // A local Finished is logged before it is sent. It needs a later record-processing
        // or normal close entry from the same attempt, or a failed read of application data.
        const failed = validatedFlight && /^(?:handling exception|Fatal\s*\(UNEXPECTED_MESSAGE\))/i.test(msg)
            && /^(?:SSLSocketImpl|TransportContext)\.java:/i.test(src || '')
            ? tlsPrimaryThrowable(record.rawLines, record.prefixLength, bodyEnd) : null;
        if (isApplicationRead(failed)) return { basis: 'jsse-application-read', evidence: [first.cipherChange, first.evidence,
            last.cipherChange, last.evidence, tlsRecordEvidence(record, 'JSSE application read', undefined, failed.offset)] };
        const recordProgress = /^keyLimitCountdown:\s*-?\d+\s*$/i.test(msg) && /^SSLCipher\.java:/i.test(src || '');
        const normalClose = /^duplex close of SSLSocket$/i.test(msg) && /^SSLSocketImpl\.java:/i.test(src || '');
        if (validatedFlight && (recordProgress || normalClose)) {
            return { basis: 'legacy-jsse-verified-flight', evidence: [first.cipherChange, first.evidence,
                last.cipherChange, last.evidence, tlsRecordEvidence(record, 'JSSE post-exchange observation')] };
        }
        return null;
    }

    summarize(interaction, source) {
        const ambiguous = isTlsCorrelationAmbiguous(interaction);
        const scope = { ...source, interactionId: interaction.id, correlation: interaction.correlationQuality,
            perspective: ambiguous ? tlsFact('unknown') : tlsFact(interaction.localEndpointRole ? 'observed' : 'unknown',
                interaction.localEndpointRole, [this.roleEvidence]),
            remoteAddress: ambiguous ? tlsFact('unknown') : agreeTlsObservations(this.remoteAddresses),
            peerHost: ambiguous ? tlsFact('unknown') : agreeTlsObservations(this.peerHosts),
            connectionId: ambiguous ? tlsFact('unknown') : agreeTlsObservations(this.connectionIds),
            sni: ambiguous ? tlsFact('unknown') : agreeTlsObservations(this.serverNames, value => value, value => value.toLowerCase()),
            warnings: interaction.correlationWarnings };
        if (ambiguous) return { scope, handshake: { status: 'ambiguous', evidence: [], missing: ['connection-correlation'] } };

        const protocol = this.protocol();
        const cipherSuite = agreeTlsObservations([...(this.serverHello?.cipherSuites || []), ...this.explicitCiphers], cipher);
        const selectedPsk = this.serverHello?.complete && !this.serverHello.hasPsk && protocol.selected.value === 'TLSv1.3'
            ? tlsFact('not-applicable', null, [this.serverHello.evidence])
            : this.serverHello?.hasPsk && !this.serverHello.selectedPsk.length
                ? tlsFact('unknown', null, [this.serverHello.evidence]) : agreeTlsObservations(this.serverHello?.selectedPsk, pskIndex);
        const pskOnly = protocol.selected.value === 'TLSv1.3' && selectedPsk.status === 'observed'
            && this.serverHello.complete && !this.serverHello.hasKeyShare;
        const pskOrigin = selectedPsk.status === 'observed' && this.resumed && !this.resumptionRejected
            ? project(this.resumed)
            : tlsFact(['observed', 'inconsistent'].includes(selectedPsk.status) ? 'unknown' : selectedPsk.status, null, selectedPsk.evidence);
        const failures = interaction.failureEvidence.filter(item => item.promotesHandshakeFailure).map(item => item.evidence);
        const status = failures.length ? 'failed' : this.completion ? 'completed' : 'incomplete';
        const beforeTls13 = PRE13.test(protocol.selected.value);
        const clientId = this.clientHellos.at(-1)?.sessionId;
        const serverId = this.serverHello?.sessionId;
        const legacyResume = beforeTls13 && !this.resumptionRejected && status === 'completed' && !this.fullHandshake
            && /^(?:[0-9a-f]{2}){1,32}$/i.test(clientId?.value) && clientId.value.toLowerCase() === serverId?.value.toLowerCase()
            && this.finished[0]?.action === (interaction.localEndpointRole === 'server' ? 'produced' : 'consuming');
        const resumedSession = withBasis(tlsFact('not-applicable', null, [clientId?.evidence, serverId?.evidence]), 'resumed-session');
        const suiteExchange = beforeTls13 && this.serverHello?.complete
            && (this.serverKeyExchange || this.clientKeyExchange || this.certificates.server)
            ? legacyKeyExchange(cipherSuite.value?.name) : null;
        // The messages name the method that ran. It must be the method of the selected suite.
        const conflict = suiteExchange && [this.serverKeyExchange, this.clientKeyExchange].some(item => item
            && (item.exchange ? item.exchange !== suiteExchange : suiteExchange === 'static-rsa' && item === this.serverKeyExchange));
        const staticRsa = suiteExchange === 'static-rsa' && !this.serverKeyExchange && !conflict;
        const exchangeEvidence = [...cipherSuite.evidence, (this.serverKeyExchange || this.clientKeyExchange)?.evidence];

        let selectedGroup = groupFact([...(this.serverHello?.selectedGroups || []),
            ...(beforeTls13 ? this.serverKeyExchange?.selectedGroups || [] : [])]);
        if (pskOnly) selectedGroup = withBasis(tlsFact('not-applicable', null, selectedPsk.evidence), 'psk-only');
        else if (legacyResume) selectedGroup = resumedSession;
        else if (selectedGroup.status === 'missing' && staticRsa) {
            selectedGroup = withBasis(tlsFact('not-applicable', null, exchangeEvidence), 'static-rsa');
        } else if (selectedGroup.status === 'missing' && suiteExchange === 'dhe' && !conflict) {
            // SunJSSE prints the DHE prime, not a group name.
            selectedGroup = withBasis(tlsFact('unknown', null, exchangeEvidence), 'dhe');
        }
        const groupType = selectedGroup.value?.classification;
        const keyExchange = conflict ? tlsFact('inconsistent', null, [...cipherSuite.evidence, this.serverKeyExchange?.evidence, this.clientKeyExchange?.evidence])
            : selectedGroup.status === 'observed' && (protocol.selected.status === 'inconsistent'
            || (groupType === 'hybrid' && beforeTls13))
            ? tlsFact('inconsistent', null, [...selectedGroup.evidence, ...protocol.selected.evidence])
            : staticRsa && selectedGroup.basis === 'static-rsa' || selectedGroup.basis === 'dhe'
                || (selectedGroup.status === 'missing' && suiteExchange === 'ecdhe')
                ? withBasis(tlsFact('observed', 'classical', exchangeEvidence), suiteExchange)
            : selectedGroup.status !== 'observed' ? selectedGroup : tlsFact(groupType === 'unknown' ? 'unknown' : 'observed',
                groupType === 'unknown' ? null : groupType, selectedGroup.evidence);

        const clientHellos = this.clientHellos.map((hello, index) => ({
            flight: index + 1, complete: hello.complete, evidence: [hello.evidence],
            versions: project(hello.versions, values => values.map(value => normalizeTlsVersion(value) ?? value)),
            legacyVersion: project(hello.legacyVersion, normalizeTlsVersion),
            groups: hello.complete && hello.hasGroups === false
                ? { ...tlsFact('observed', [], [hello.evidence]), basis: 'extension-absent' }
                : project(hello.groups, values => values.map(group)),
            shares: hello.shares ? tlsFact('observed', hello.shares.map(item => group(item.value)),
                hello.shares.length ? hello.shares.map(item => item.evidence) : [hello.sharesEvidence]) : tlsFact('missing'),
            pskModes: project(hello.pskModes),
        }));
        const serverSignature = this.signatures.server ? signatureFact(this.signatures.server.signatures)
            : ['resumed-session', 'static-rsa'].includes(selectedGroup.basis) ? { ...selectedGroup }
            : beforeTls13 ? signatureFact(this.serverKeyExchange?.signatures, 'ServerKeyExchange')
                : pskOnly || selectedPsk.status === 'observed' ? tlsFact('not-applicable', null, selectedPsk.evidence) : tlsFact('missing');
        const authentication = {
            server: { signature: serverSignature, certificate: certificateFacts(this.certificates.server) },
            client: { signature: signatureFact(this.signatures.client?.signatures), certificate: certificateFacts(this.certificates.client) },
        };
        const postHandshakeIssues = distinctIssues(interaction.failureEvidence.filter(item => item.phase === 'post-handshake'
            && ['connection_reset', 'socket_timeout', 'socket_close_error'].includes(item.key)));
        const missing = [];
        if (!clientHellos.length) missing.push('client-hello');
        if (this.retry && clientHellos.length < 2) missing.push('retry-client-hello');
        if (!this.serverHello) missing.push('final-server-hello');
        if (!this.completion && !failures.length) missing.push('completion');
        const mode = pskOrigin.value === 'resumption' ? pskOrigin : legacyResume
            ? tlsFact('observed', 'resumption', resumedSession.evidence)
            : selectedPsk.status === 'observed' ? tlsFact('observed', 'psk', selectedPsk.evidence)
                : this.certificates.server?.certificates?.length ? tlsFact('observed', 'certificate-handshake', [this.certificates.server.evidence]) : tlsFact('missing');
        const accepted = this.encryptedExtensions?.early;
        const offered = this.clientHellos.flatMap(item => item.early ? [item.early] : []);
        const earlyData = {
            offer: offered.length ? tlsFact('observed', 'offered', offered) : tlsFact('missing'),
            acceptance: accepted ? tlsFact('observed', 'accepted', [accepted]) : offered.length && this.encryptedExtensions?.complete
                ? tlsFact('observed', 'not-accepted', [this.encryptedExtensions.evidence]) : tlsFact('missing'),
            payload: this.earlyPayload.length ? tlsFact('observed', 'observed', this.earlyPayload) : tlsFact('missing'),
            end: this.endOfEarlyData ? tlsFact('observed', 'end-of-early-data', [this.endOfEarlyData]) : tlsFact('missing'),
        };
        const guidance = [];
        const knownHybrid = clientHellos.some(hello => hello.groups.value?.some(item => item.classification === 'hybrid'));
        if (keyExchange.value === 'hybrid' && status !== 'completed') guidance.push({ rule: status === 'failed' ? 'hybrid-failed' : 'hybrid-incomplete',
            evidence: [...keyExchange.evidence, ...failures] });
        if (keyExchange.value === 'hybrid' && clientHellos.some(hello => hello.groups.value?.some(item => item.classification === 'classical'))) {
            guidance.push({ rule: 'classical-alternatives-offered', evidence: clientHellos.flatMap(hello => hello.groups.evidence) });
        }
        // Every hybrid group needs TLS 1.3, so an older selected version already
        // explains the outcome, whether or not a classical group was captured.
        if (knownHybrid && beforeTls13 && keyExchange.status !== 'inconsistent') guidance.push({ rule: 'older-version-selected-after-hybrid-offer',
            evidence: [...clientHellos.flatMap(hello => hello.groups.evidence), ...protocol.selected.evidence] });
        else if (knownHybrid && keyExchange.value === 'classical') guidance.push({ rule: 'classical-selected-after-hybrid-offer',
            evidence: [...clientHellos.flatMap(hello => hello.groups.evidence), ...keyExchange.evidence] });
        else if (knownHybrid && selectedGroup.status === 'missing') guidance.push({ rule: 'hybrid-offered-no-selection',
            evidence: clientHellos.flatMap(hello => hello.groups.evidence) });
        else if (!knownHybrid && clientHellos.length && clientHellos.every(hello => hello.complete && hello.groups.status === 'observed')) {
            guidance.push({ rule: 'no-known-hybrid-offered', evidence: clientHellos.flatMap(hello => hello.groups.evidence) });
        }
        if (selectedGroup.status === 'missing' && !this.serverHello && !knownHybrid) guidance.push({ rule: 'final-server-hello-needed',
            evidence: clientHellos.flatMap(hello => hello.evidence) });
        const trustRejections = this.trust.filter(item => item.value === 'rejected');
        return {
            scope, protocol, cipherSuite, clientHellos, retryGroup: groupFact(this.retry?.retryGroups),
            selectedGroup, keyExchange, serverGroups: project(this.encryptedExtensions?.groups, values => values.map(group)),
            authentication, validation: { trust: agreeTlsObservations(trustRejections.length ? trustRejections : this.trust),
                hostname: agreeTlsObservations(this.hostname), anchor: this.trustAnchor },
            handshake: { status, basis: this.completion?.basis ?? null, completionEvidence: this.completion?.evidence || [],
                evidence: status === 'failed' ? failures : this.completion?.evidence || this.finished.map(item => item.evidence),
                missing, mode, postHandshakeIssues },
            psk: { selection: selectedPsk, origin: pskOrigin }, earlyData, ignoredExtensions: this.ignoredExtensions, guidance,
        };
    }
}
