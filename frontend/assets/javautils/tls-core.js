// SunJSSE includes the key exchange algorithm in its TLS 1.2 message headers.
export const TLS_KEY_EXCHANGE_MESSAGE = /^(Produced|Consuming)\s+((?:(?:DH|ECDH|ECDHE|RSA)\s+)?ClientKeyExchange|(?:(?:DH|ECDH)\s+)?ServerKeyExchange)\s+handshake message\b/i;

// JDK-8393456 emits this diagnostic from the client's (EC)DH consumer.
// A bare unexpected_message alert carries no information about certificates.
export const MISSING_SERVER_CERTIFICATE_DIAGNOSTIC = /(?:^\s*|\bFatal\s+\(UNEXPECTED_MESSAGE\):\s*|\bSSL(?:Protocol|Handshake)Exception:\s*(?:\(unexpected_message\)\s*)?)No X\.509 credentials negotiated for (?:EC)?DH ServerKeyExchange: missing Certificate(?=\s*(?:$|[("]))/i;

const FAILURE_REASON_RULES = Object.freeze([
    {
        key: 'fatal_missing_server_certificate',
        priority: 96,
        regex: MISSING_SERVER_CERTIFICATE_DIAGNOSTIC,
        normalize: match => match[0].trim(),
    },
    {
        key: 'tls13_fatal_alert',
        priority: 94,
        regex: /(?:Received|Sent) TLS 1\.3 error alert:\s*[a-z0-9_]+ \(reported level: [^)]+\)/i,
        normalize: match => match[0],
    },
    {
        key: 'local_fatal_alert',
        priority: 93,
        regex: /Fatal\s+\(([A-Z0-9_]+)\):\s*([^\r\n]*)|(SEND|RECV) TLSv?[\d.]+ ALERT:\s*fatal,\s*description\s*=\s*([a-z0-9_]+)/i,
        normalize: match => match[1] ? `Fatal (${match[1]}): ${match[2].replace(/\s*\($/, '').trim()}` : `${match[3].toUpperCase() === 'SEND' ? 'Sent' : 'Received'} fatal alert: ${match[4]}`,
    },
    {
        key: 'sent_fatal_alert',
        // A generic sent alert must not hide an observed cipher/PKIX cause.
        priority: 74,
        regex: /Sent fatal alert:\s*([a-z0-9_]+)/i,
        normalize: match => `Sent fatal alert: ${match[1].toLowerCase()}`,
    },
    {
        key: 'fatal_certificate_unknown',
        priority: 100,
        regex: /Fatal\s+\(CERTIFICATE_UNKNOWN\):\s*Received fatal alert:\s*certificate_unknown|Received fatal alert:\s*certificate_unknown/i,
        normalize: () => 'Received fatal alert: certificate_unknown',
    },
    {
        key: 'fatal_handshake_failure',
        priority: 95,
        regex: /Fatal\s+\(HANDSHAKE_FAILURE\):\s*Received fatal alert:\s*handshake_failure|Received fatal alert:\s*handshake_failure/i,
        normalize: () => 'Received fatal alert: handshake_failure',
    },
    {
        key: 'fatal_alert',
        priority: 94,
        regex: /(?:Fatal\s+\([^)]+\):\s*)?Received fatal alert:\s*([a-z0-9_]+)/i,
        normalize: (match) => `Received fatal alert: ${String(match[1] || '').toLowerCase()}`,
    },
    {
        key: 'hostname_verification',
        priority: 92,
        regex: /No subject alternative DNS name matching\s+(\S+?)\.?\s+found|No name matching\s+(\S+?)\.?\s+found|Hostname\s+(\S+?)\s+not verified|No subject alternative names present/i,
        normalize: (match) => {
            if (/names present/i.test(match[0])) return 'Certificate name mismatch: the certificate has no subject alternative names';
            const host = String(match[1] || match[2] || match[3] || '').replace(/[.,]+$/, '');
            return host
                ? `Certificate name mismatch: no certificate name matching ${host} found`
                : 'Certificate name mismatch: no certificate name matching the requested host found';
        },
    },
    {
        key: 'ssl_handshake_exception',
        priority: 90,
        regex: /SSLHandshakeException:.*$/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'pkix',
        priority: 85,
        regex: /PKIX path (?:building|validation) failed.*$/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'handshake_verification',
        priority: 86,
        regex: /(?:Finished (?:message |handshake )?(?:verification failed|verify_data (?:mismatch|is incorrect))|(?:Finished|CertificateVerify) message cannot be verified|Invalid (?:Finished|CertificateVerify) (?:message|signature)|(?:Invalid|Incorrect) verify_data in Finished message).*$/i,
        normalize: match => match[0].trim(),
    },
    {
        key: 'no_common_cipher_suite',
        priority: 75,
        regex: /No cipher suites? in common/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'no_available_auth_scheme',
        priority: 70,
        regex: /No available authentication scheme.*$/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'keymgr_no_matching_key',
        priority: 65,
        regex: /KeyMgr:\s*no matching key found.*$/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'issuers_do_not_match',
        priority: 60,
        regex: /issuers do not match.*$/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'connection_reset',
        priority: 50,
        regex: /java\.net\.SocketException:\s*Connection reset|java\.net\.SocketException:\s*Broken pipe|\bEOFException\b|Connection closed by peer/i,
        normalize: (match) => match[0].trim(),
    },
    {
        key: 'socket_timeout',
        priority: 40,
        regex: /(?:java\.net\.)?SocketTimeoutException\b(?::[^\r\n]*)?/i,
        normalize: match => match[0].replace(/^java\.net\./i, '').trim(),
    },
    {
        key: 'no_x509_cert_selected',
        priority: 30,
        regex: /No X\.509 cert selected(?:.*)$/i,
        normalize: (match) => match[0].trim(),
    },
].sort((left, right) => right.priority - left.priority));

// Read only the structured payload of an actual JSSE alert record. A fatal
// alert is evidence even when the capture ends before the following exception.
export function readTlsAlert(message, rawLines, { tlsVersion = null, rawStart = 0, bodyEnd = rawLines.length } = {}) {
    const verb = String(message).match(/^(Received|Consuming|Produced|Sent)\s+alert message\b/i)?.[1]?.toLowerCase();
    if (!verb) return null;
    const payload = rawLines.slice(rawStart, bodyEnd).join('\n').match(/"Alert"\s*:\s*\{([^}]*)/)?.[1];
    if (payload == null) return null;
    const level = payload.match(/"level"\s*:\s*"(warning|fatal)"/i)?.[1]?.toLowerCase();
    const description = payload.match(/"description"\s*:\s*"([a-z0-9_]+)"/i)?.[1]?.toLowerCase() || null;
    const action = { received: 'Received', consuming: 'Consumed', produced: 'Produced', sent: 'Sent' }[verb];
    const origin = ['received', 'consuming'].includes(verb) ? 'Received' : 'Sent';
    // RFC 8446 section 6: error/unknown alerts are fatal regardless of the
    // received level. Keep the actual level distinct from that interpretation.
    const tls13Error = tlsVersion === 'TLSv1.3' && description != null
        && !['close_notify', 'user_canceled'].includes(description);
    const isFailure = level === 'fatal' || tls13Error;
    const reason = level === 'fatal' ? `${origin} fatal alert: ${description || 'unspecified'}`
        : tls13Error ? `${origin} TLS 1.3 error alert: ${description} (reported level: ${level || 'not captured'})` : null;
    return { level, description, action, isFailure, reason };
}

export const TLS_FAILURE_HIGHLIGHT =
    /Fatal\s+\([^)]+\):|(?:Sent|Received) fatal alert:\s*[a-z0-9_]+|(?:SEND|RECV) TLSv?[\d.]+ ALERT:\s*fatal|No cipher suites? in common|No X\.509 cert selected|No available authentication scheme|No available client authentication scheme|KeyMgr:\s*no matching key found|issuers do not match|SSLHandshakeException|No subject alternative (?:DNS name matching|names? (?:matching|present))|No name matching|Hostname\s+\S+\s+not verified|PKIX path building failed|java\.net\.SocketException:\s*Connection reset|\bConnection reset\b|\bBroken pipe\b|\bEOFException\b|Connection closed by peer|SocketTimeoutException|Read timed out/i;

export function matchTlsFailureReason(text) {
    const value = String(text || '');
    if (!value) return null;

    for (const rule of FAILURE_REASON_RULES) {
        const match = value.match(rule.regex);
        if (!match) continue;
        return {
            key: rule.key,
            priority: rule.priority,
            text: rule.normalize(match),
        };
    }

    return null;
}

export function certificateCommonName(subject) {
    const match = String(subject || '').match(/(?:^|,\s*)CN\s*=\s*("(?:\\.|[^"\\])*"|(?:\\.|[^,])*)/i);
    if (!match) return null;
    const value = match[1].trim().replace(/^"(.*)"$/, '$1');
    return value.replace(/\\([,+"\\<>;= ])/g, '$1');
}

// SunJSSE also reports I/O failures as local fatal alerts, long after the
// handshake: "Fatal (UNEXPECTED_MESSAGE): <text of the exception>" for a socket, and
// INTERNAL_ERROR when input is closed early. Every other alert is a TLS verdict.
const LOCAL_FATAL = /^\s*Fatal\s+\(([A-Z0-9_]+)\):\s*(.*?)\s*\(?\s*$/i;
const CLOSED_EARLY = /^closing inbound before receiving peer's close_notify\b/i;
const TRANSPORT_REASON = /^(?:Connection reset(?: by peer)?|Connection closed by peer|Connection timed out|Read timed out|Broken pipe|Socket (?:is )?closed|Stream closed|Software caused connection abort|An (?:established connection was aborted|existing connection was forcibly closed) by .+|Remote host terminated the connection)\s*(?:[:(].*)?\.?$/i;
const TRANSPORT_EXCEPTION = /^(?:java\.net\.Socket(?:Timeout)?Exception|java\.io\.(?:EOF|InterruptedIO)Exception|java\.nio\.channels\.(?:Asynchronous|Closed)\w*Exception)\b/;
const SENT_ALERT = /^(?:Sent fatal alert:\s*|.*\bSEND (?:TLS|SSL)v?[\d.]+ ALERT:\s*fatal,\s*description\s*=\s*)([a-z0-9_]+)\s*$/i;

export const tlsFatalAlert = message => String(message ?? '').match(LOCAL_FATAL)?.[1].toLowerCase() ?? null;
export const isTlsTransportException = throwable => TRANSPORT_EXCEPTION.test(throwable?.type ?? '');

// Operating-system messages are localized; the exception class is not. JSSE prints
// the text of the exception as the reason. A record in which the two disagree is
// not a plain I/O failure.
function isTransportFatal(alert, reason, throwable) {
    if (alert === 'internal_error') return CLOSED_EARLY.test(reason);
    if (alert !== 'unexpected_message') return false;
    if (!throwable) return TRANSPORT_REASON.test(reason);
    if ((throwable.message.replace(/^\([a-z0-9_]+\)\s*/, '') || 'null') !== reason) return false;
    return isTlsTransportException(throwable)
        || /^(?:javax\.net\.ssl\.SSL|java\.io\.IO)Exception$/.test(throwable.type) && TRANSPORT_REASON.test(reason);
}

function postHandshakeTransport(text, { throwable, transportAlert }) {
    const [, alert, reason] = String(text ?? '').match(LOCAL_FATAL) || [];
    // JSSE's own reaction to a dead socket is not a separate TLS verdict.
    const consequence = transportAlert != null && String(text ?? '').match(SENT_ALERT)?.[1].toLowerCase() === transportAlert;
    if (!consequence && !(alert && isTransportFatal(alert.toLowerCase(), reason, throwable))) return null;
    return { key: /timed out/i.test(reason) ? 'socket_timeout' : 'connection_reset', priority: 50,
        text: text.trim().replace(/\s*\($/, ''), phase: 'post-handshake', promotesHandshakeFailure: false,
        ...(consequence ? { consequence } : {}) };
}

export function classifyTlsFailureEvidence(text, {
    sawHandshakeFinished = false,
    closing = false,
    // The exception of the same record, and the alert of a transport failure just before it.
    throwable = null,
    transportAlert = null,
} = {}) {
    if (sawHandshakeFinished && closing && [null, 'unexpected_message', 'internal_error'].includes(tlsFatalAlert(text)) && !/(?:received|sent) fatal alert:/i.test(text)
        && /\bSocketException\b|closing inbound before receiving peer's close_notify|^(?:SSLSocket )?duplex close failed|^input stream close depletion failed/i.test(text)) {
        return { key: 'socket_close_error', priority: 50, text: text.trim().replace(/\s*\($/, ''),
            phase: 'post-handshake', promotesHandshakeFailure: false };
    }
    const transport = sawHandshakeFinished ? postHandshakeTransport(text, { throwable, transportAlert }) : null;
    if (transport) return closing ? { ...transport, key: 'socket_close_error' } : transport;
    const evidence = matchTlsFailureReason(text);
    if (!evidence) return null;

    const handshakeError = /fatal|verification/.test(evidence.key)
        || ['ssl_handshake_exception', 'pkix', 'no_common_cipher_suite'].includes(evidence.key);
    const phase = sawHandshakeFinished && !handshakeError ? 'post-handshake' : 'handshake';
    return {
        ...evidence,
        phase,
        // Algorithm/key selection misses are diagnostic candidates, not a
        // failed handshake. TLS 1.3 peers can also reject client auth after the
        // local Finished exchange; an explicit fatal alert remains a failure.
        // Socket timeouts can be retried on the same SSLSocket. They are not
        // terminal evidence, including when the capture ends before recovery.
        promotesHandshakeFailure: !['socket_timeout', 'no_available_auth_scheme', 'keymgr_no_matching_key', 'issuers_do_not_match', 'no_x509_cert_selected'].includes(evidence.key)
            && phase === 'handshake',
    };
}

export function deriveTlsDirection({
    initiatedByLocal = false,
    initiatedByPeer = false,
} = {}) {
    if (initiatedByLocal && !initiatedByPeer) return 'outbound';
    if (initiatedByPeer && !initiatedByLocal) return 'inbound';
    if (initiatedByLocal && initiatedByPeer) return 'both';
    return 'unknown';
}

export function resolveTlsPeerHost({
    peerHost = null,
    sni = null,
    direction = 'unknown',
} = {}) {
    const explicitPeerHost = String(peerHost || '').trim();
    if (explicitPeerHost) return explicitPeerHost;
    if (direction !== 'outbound') return null;

    const targetName = String(sni || '').trim();
    if (targetName) return targetName;

    return null;
}

export function summarizeTlsTransportFailure(failureReason, {
    sawClientHello = false,
    sawServerHello = false,
} = {}) {
    const value = String(failureReason || '').trim();
    if (!value) return null;
    // An alert such as BAD_RECORD_MAC says more than the socket text next to it.
    if (![null, 'unexpected_message', 'internal_error', 'handshake_failure'].includes(tlsFatalAlert(value))) return null;

    // Missing log messages do not establish wire order or who reset a socket.
    const context = `handshake phase unknown${!sawServerHello ? '; ServerHello not captured' : ''}`;
    if (/broken pipe/i.test(value)) {
        return `Broken pipe (socket write failed; ${context})`;
    }
    if (/\bEOFException\b/i.test(value)) {
        return `Unexpected EOF (${context})`;
    }
    if (/connection closed by peer/i.test(value)) {
        return `Peer closed connection (${context})`;
    }
    if (/connection reset/i.test(value)) {
        return `Connection reset (${context})`;
    }

    return null;
}

export function isTlsCorrelationAmbiguous(interaction) {
    return ['ambiguous-legacy', 'ambiguous-thread'].includes(interaction?.correlationQuality);
}
