import { classifyTlsFailureEvidence, readTlsAlert, isTlsCorrelationAmbiguous, TLS_KEY_EXCHANGE_MESSAGE } from './tls-core.js';
import { explainIssueText } from './tls-explanations.js';
import { tlsRecordBodyEnd, TLS_DIAGNOSTIC } from './tls-log-records.js';

const MESSAGE = /^(Produced|Consuming)\s+(?:(client|server)\s+)?(ClientHello|ServerHello|HelloRetryRequest|EncryptedExtensions|CertificateRequest|CertificateVerify|Certificate|Finished|NewSessionTicket|KeyUpdate|ClientKeyExchange|ServerKeyExchange|ServerHelloDone|EndOfEarlyData)\b/i;
const reliableTime = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER && Number.isFinite(new Date(value).getTime());

// A sequence of observations in file order, not a reconstructed wire exchange.
// Repeated messages, retries, absent clocks and repeated diagnostics stay distinct.
export function tlsObservedSequence(interaction) {
    if (interaction.correlationQuality === 'ambiguous-legacy') return [];
    const ambiguous = isTlsCorrelationAmbiguous(interaction);
    const events = [];
    // The parser saw the whole record and connection state when it separated
    // transport from TLS failure. Reuse that decision for the same source line.
    const decided = new Map((ambiguous ? [] : interaction.failureEvidence || [])
        .filter(item => item.evidence).map(item => [item.evidence.startLine, item]));
    for (const record of interaction.observedRecords || []) {
        const bodyEnd = record.bodyEnd ?? tlsRecordBodyEnd(interaction.rawLines, record);
        const completed = !ambiguous && Number.isInteger(interaction.handshakeCompletionLine)
            && record.sourceStart + record.prefixLength - 1 > interaction.handshakeCompletionLine;
        const add = (title, action, kind, offset = record.prefixLength - 1) => {
            const rawIndex = record.rawStart + offset;
            events.push({ title, action, kind, rawIndex,
                sourceLine: record.sourceStart + offset,
                epochMillis: reliableTime(record.epochMillis) ? record.epochMillis : null,
                tsRaw: record.tsRaw, postHandshake: completed,
            });
        };
        // One alert record is one event, also when it only follows a transport error.
        const isAlert = /^(Produced|Consuming|Received|Sent)\s+alert\b/i.test(record.message);
        const related = isAlert && decided.get(record.sourceStart + record.prefixLength - 1)?.phase === 'post-handshake';
        const match = record.message.match(MESSAGE) || record.message.match(TLS_KEY_EXCHANGE_MESSAGE);
        if (match) {
            const action = match[1].toLowerCase() === 'produced' ? 'Produced' : 'Consumed';
            add(record.handshakeKind === 'helloretryrequest' ? 'HelloRetryRequest'
                : [match[2], match[3]].filter(Boolean).join(' '), action, 'handshake');
        } else if (/^Handshake (completed|finished)\b/i.test(record.message)) {
            add('Handshake completion', 'Observed', 'handshake');
        } else if (isAlert) {
            const alert = readTlsAlert(record.message, interaction.rawLines, {
                rawStart: record.rawStart, bodyEnd, tlsVersion: interaction.tlsVersion,
            });
            const verb = record.message.split(/\s/)[0].toLowerCase();
            const title = alert?.level === 'fatal' ? 'Fatal alert'
                : alert?.isFailure ? `TLS 1.3 error alert (reported level: ${alert.level || 'not captured'})` : 'Alert';
            add(alert?.description ? `${title}: ${alert.description}` : 'Alert (description not captured)',
                ({ produced: 'Produced', consuming: 'Consumed', received: 'Received', sent: 'Sent' })[verb], related ? 'transport' : alert?.isFailure ? 'failure' : 'alert');
        } else if (record.format === 'legacy' && /^\*\*\*\s/.test(interaction.rawLines[record.rawStart])) {
            add(interaction.rawLines[record.rawStart].replace(/^\*\*\*\s*/, ''), 'Observed', 'handshake');
        }
        const evidenceAt = (text, offset) => decided.get(record.sourceStart + offset)
            || classifyTlsFailureEvidence(text, { sawHandshakeFinished: completed });
        const evidence = isAlert ? null : evidenceAt(record.message, record.prefixLength - 1);
        if (evidence) add(evidence.text, /^Received fatal alert:/i.test(evidence.text) ? 'Received' : /^Sent fatal alert:/i.test(evidence.text) ? 'Sent' : 'Diagnostic', evidence.promotesHandshakeFailure ? 'failure' : evidence.phase === 'post-handshake' ? 'transport' : 'hint');
        if (!TLS_DIAGNOSTIC.test(record.message)) continue;
        // Body diagnostics point to the exact physical source line, even when
        // other threads' records occur between this interaction's records.
        for (let offset = record.prefixLength; offset < bodyEnd - record.rawStart; offset++) {
            const text = interaction.rawLines[record.rawStart + offset];
            const detail = evidenceAt(text, offset);
            if (detail) add(detail.text, 'Diagnostic', detail.promotesHandshakeFailure ? 'failure' : detail.phase === 'post-handshake' ? 'transport' : 'hint', offset);
        }
    }
    return events;
}

export function tlsDiagnosis(interaction) {
    if (isTlsCorrelationAmbiguous(interaction)) return 'Grouping uncertain';
    if (interaction.outcome === 'failure') {
        const key = explainIssueText(interaction.failureReason)?.key;
        if (key?.includes('during TLS handshake')) return interaction.failureReason;
        return key && !['Received fatal alert:', 'local-fatal'].includes(key)
            ? key.replaceAll('_', ' ') : interaction.failureReason || 'TLS failure';
    }
    return interaction.outcome === 'success' ? 'Local handshake completion observed' : 'No final outcome captured';
}

export function tlsCaptureCoverage(interaction) {
    if (isTlsCorrelationAmbiguous(interaction)) return 'Handshake stages cannot be assigned reliably to a single connection.';
    return [
        `ClientHello: ${interaction.sawClientHello ? 'observed' : 'not captured'}`,
        `ServerHello: ${interaction.sawServerHello ? 'observed' : 'not captured'}`,
        `Local completion: ${interaction.sawHandshakeFinished ? 'observed' : 'not captured'}`,
        ...(interaction.timeQuality === 'reversed' ? ['Clock moves backwards; span and period filtering unavailable']
            : interaction.timeQuality === 'unavailable' ? ['Incomplete or ambiguous clock; span and period filtering unavailable'] : []),
    ].join(' · ');
}

export function reconcileTlsSelection(selected, visible, autoSelect = false) {
    if (selected && visible.includes(selected)) return selected;
    return autoSelect ? visible[0] || null : null;
}
