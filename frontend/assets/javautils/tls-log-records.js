// SunJSSE console output is not JSON and is not a stable public API.
const COMPACT = /^\s*javax\.net\.ssl\|(?<level>[^|]+)\|(?<tid>[^|]*)\|(?<thread>.*?)\|(?<ts>\d{4}-\d{2}-\d{2} [^|]+)\|(?<src>[^|]*)\|(?<msg>.*)$/i;
const LEGACY_RECORD = /^(?<thread>.+?),\s*(?<action>READ|WRITE):\s*(?:TLSv?\d(?:\.\d)?|SSLv\d)/;
const EXPANDED_KEY_LIMIT = /^\s*"message"\s*:\s*"(KeyLimit (?:read|write) side:\s*algorithm\s*=\s*[^"\s]+:KEYUPDATE)\s*$/i;
const KEY_LIMIT_COUNTDOWN = /^\s*(countdown value\s*=\s*\d+)"[,]?\s*$/i;
export const TLS_DIAGNOSTIC = /Fatal\s*\(|exception|fatal alert|handshake failed|close.*failed|(?:SEND|RECV).*ALERT:/i;
export const TLS_BODY_TOKEN = /"((?:[^"\\]|\\.)*)"\s*:|"(?:[^"\\]|\\.)*"|[{}\[\]]/g;
export const TLS_HEX_DUMP_LINE = /^\s*\p{ASCII_Hex_Digit}{4,8}\s*:/u;

export function compactTlsInlineBody(message) {
    // A compact body can start on the next line, or with a structured value
    // after the handshake message label. Other parentheses belong to the header.
    const opener = message.match(/\(\s*$|\bmessage\s+\((?=\s*["{\[)])/i);
    return opener ? message.slice(opener.index + opener[0].length) : null;
}

function expandedTlsRecordBodyEnd(lines, bodyStart, rawEnd) {
    const expectedClosers = ['}'];
    let inThrowable = false;
    for (let index = bodyStart; index < rawEnd; index++) {
        const line = lines[index].trim();
        if (inThrowable) {
            if (/^}\s*,?$/.test(line)) inThrowable = false;
            continue;
        }
        // SSLLogger puts plain stack-trace text inside a named object.
        if (/^"throwable"\s*:\s*\{$/.test(line)) {
            inThrowable = true;
            continue;
        }
        if (TLS_HEX_DUMP_LINE.test(line)) continue;
        for (const match of line.matchAll(TLS_BODY_TOKEN)) {
            const [token] = match;
            if (token === '{' || token === '[') {
                expectedClosers.push(token === '{' ? '}' : ']');
            } else if (token === '}' || token === ']') {
                if (token !== expectedClosers.pop()) return index;
                if (expectedClosers.length === 0) {
                    // Keep a shared footer line only when it has no text after the envelope.
                    const column = match.index;
                    return column > 0 && column === line.length - 1 ? index + 1 : index;
                }
            }
        }
    }
    return rawEnd;
}

// Keep raw lines outside a message envelope for inspection, but do not
// attribute them to the message. An open, truncated body ends at the record boundary.
export function tlsRecordBodyEnd(lines, { format, message, prefixLength, rawStart = 0, rawEnd = lines.length }) {
    const bodyStart = rawStart + prefixLength;
    if (format === 'expanded') return expandedTlsRecordBodyEnd(lines, bodyStart, rawEnd);
    if (format === 'compact') {
        const inline = compactTlsInlineBody(message);
        if (inline == null || inline.endsWith(')')) return bodyStart;
    }
    for (let index = bodyStart; index < rawEnd; index++) {
        if (lines[index].trim() === ')') return index;
    }
    return rawEnd;
}

// The exception that a record reports, with its own stack. Text after the message
// body, suppressed exceptions and nested causes describe something else.
export function tlsPrimaryThrowable(rawLines, bodyStart, bodyEnd) {
    let offset = bodyStart;
    while (offset < bodyEnd && /^\s*(?:["{[]|$)/.test(rawLines[offset])) offset++;
    if (offset >= bodyEnd) return null;
    // JSSE's closing brace follows the last line of the exception, also when it has no stack.
    const alone = rawLines.slice(offset + 1, bodyEnd).every(line => /^[\s})]*$/.test(line));
    const match = (alone ? rawLines[offset].replace(/\}\s*$/, '') : rawLines[offset]).match(/^\s*([\w.$]+)(?::\s*(.*?))?\s*$/);
    if (!match) return null;
    const frames = [];
    for (let index = offset + 1; index < bodyEnd; index++) {
        const frame = rawLines[index].match(/^\s*at\s+([^\s(]+)\(/)?.[1];
        if (!frame) break;
        frames.push(frame);
    }
    return { type: match[1], message: match[2] || '', offset, frames };
}

export function parseTsUtcMillis(raw) {
    const match = String(raw).match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3}) (.+)$/);
    if (!match) return -1;
    const [, year, month, day, clockHour, minute, second, ms, zone] = match;
    // SSLLogger uses Java's kk (1–24), where 24:xx is midnight on this date.
    const hour = clockHour === '24' ? '00' : clockHour;
    const date = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second, +ms));
    if (date.getUTCFullYear() !== +year || date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day
        || date.getUTCHours() !== +hour || date.getUTCMinutes() !== +minute || date.getUTCSeconds() !== +second) return -1;
    // Ambiguous abbreviations must not be assigned a guessed offset. Java prints CST and
    // IST for several major zones, JDK 21 also BST (London, Bougainville) and EET (Cairo,
    // Amman), so they are absent. PST is also Manila. US Pacific time prints PDT from April
    // to October. CDT is kept for US Central time, though Havana prints it one hour ahead.
    if (zone === 'PST' && +month >= 4 && +month <= 10) return -1;
    const zones = { UTC: '+00:00', GMT: '+00:00', WET: '+00:00', WEST: '+01:00', CET: '+01:00', CEST: '+02:00',
        EEST: '+03:00', MSK: '+03:00', EST: '-05:00', EDT: '-04:00', CDT: '-05:00', MST: '-07:00', MDT: '-06:00',
        PST: '-08:00', PDT: '-07:00', JST: '+09:00', KST: '+09:00', SGT: '+08:00', HKT: '+08:00', AEST: '+10:00', AEDT: '+11:00',
        NZST: '+12:00', NZDT: '+13:00' };
    const offset = zones[zone] || zone.match(/^(?:GMT|UTC)?([+-]\d{2}:?\d{2})$/)?.[1];
    if (!offset) return -1;
    const value = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}${offset}`);
    return Number.isFinite(value) ? value : -1;
}

export function parseLine(line) {
    const groups = String(line).match(COMPACT)?.groups;
    return groups ? { ...groups, tid: groups.tid.trim(), msg: groups.msg.trim(),
        tsRaw: groups.ts, epochMillis: parseTsUtcMillis(groups.ts), format: 'compact' } : null;
}

export function readTlsRecords(input) {
    const lines = input.map(line => String(line).replace(/\x1b\[[0-9;]*m/g, ''));
    if (lines.length) lines[0] = lines[0].replace(/^\uFEFF/, '');
    const records = [];
    let current = null;
    for (let i = 0; i < lines.length; i++) {
        let pl = parseLine(lines[i]);
        let prefixEnd = i;
        let messageStart = i;
        if (!pl && lines[i].trim() === '{' && /^\s*"logger"\s*:\s*"javax.net.ssl"/.test(lines[i + 1] || '')) {
            const fields = {};
            for (let j = i + 1; j <= Math.min(i + 8, lines.length - 1); j++) {
                const field = lines[j].match(/^\s*"([^"]+)"\s*:\s*"(.*)"[,]?\s*$/);
                if (field) {
                    fields[field[1]] = field[2];
                    if (field[1] !== 'message') continue;
                    messageStart = prefixEnd = j;
                    break;
                }
                const keyLimit = lines[j].match(EXPANDED_KEY_LIMIT);
                if (!keyLimit) continue;
                // SunJSSE emits the newline inside the quoted KeyLimit message.
                const countdown = lines[j + 1]?.match(KEY_LIMIT_COUNTDOWN);
                if (countdown) {
                    fields.message = `${keyLimit[1]}\n${countdown[1]}`;
                    messageStart = j;
                    prefixEnd = j + 1;
                }
                break;
            }
            if (fields.message != null) pl = {
                msg: fields.message.trim(), thread: fields['thread name'], tid: fields['thread id']?.trim() || null,
                tsRaw: fields.time, epochMillis: parseTsUtcMillis(fields.time), src: fields.caller, format: 'expanded',
            };
        }
        if (pl) {
            current = { pl, rawLines: lines.slice(i, prefixEnd + 1), prefixLength: prefixEnd - i + 1,
                messageOffset: messageStart - i, sourceStart: i + 1 };
            records.push(current);
            i = prefixEnd;
        } else if (current) current.rawLines.push(lines[i]);
    }
    if (records.length) return records;
    // Old SunJSSE prints handshake bodies without thread IDs or timestamps.
    // A shared, interleaved legacy stream cannot be correlated reliably.
    const legacyNames = new Set(lines.map(line => line.match(LEGACY_RECORD)?.groups?.thread).filter(Boolean));
    const ambiguous = legacyNames.size > 1;
    const thread = legacyNames.size === 1 ? [...legacyNames][0] : null;
    let action = null;
    let role = null;
    let sawCertificateRequest = false;
    let pendingHello = null;
    for (const [lineIndex, line] of lines.entries()) {
        const record = line.match(LEGACY_RECORD)?.groups;
        if (record) action = record.action;
        let message = null;
        if (/^\*\*\* ClientHello\b/.test(line)) {
            sawCertificateRequest = false;
            role = action === 'READ' ? 'server' : null;
            message = role === 'server' ? 'Consuming ClientHello handshake message' : 'Legacy ClientHello';
        } else if (/^\*\*\* ServerHello,/.test(line)) {
            message = `${role === 'server' ? 'Produced' : 'Consuming'} ServerHello handshake message ${line}`;
        } else if (/^\*\*\* Finished\s*$/.test(line)) {
            message = `${action === 'READ' ? 'Consuming' : 'Produced'} Finished handshake message`;
        } else if (/^\*\*\* CertificateRequest/.test(line)) {
            sawCertificateRequest = true;
            message = 'CertificateRequest handshake message';
        } else if (/^\*\*\* CertificateVerify\s*$/.test(line)) {
            message = `${role === 'server' ? 'Consuming' : 'Produced'} CertificateVerify handshake message`;
        } else if (/^\*\*\* (?:ECDH|DH) ServerKeyExchange\b/i.test(line)) {
            message = `${role === 'server' ? 'Produced' : 'Consuming'} ${line.slice(4).trim()} handshake message`;
        } else if (/^\*\*\* Certificate chain/.test(line)) {
            message = sawCertificateRequest ? `${role === 'server' ? 'Consuming' : 'Produced'} client Certificate message` : 'Server Certificate message';
        }
        else if (record || /(?:SEND|RECV).*ALERT:|handling exception:|SSLHandshakeException:|^%% Cached (?:client|server) session:|^Found trusted certificate:/.test(line)) message = line;
        if (record?.action === 'WRITE' && role == null && pendingHello) {
            pendingHello.pl.msg = 'Produced ClientHello handshake message';
            pendingHello = null;
            role = 'client';
        }
        if (message) {
            current = { pl: { msg: message, thread, tid: null, epochMillis: -1, tsRaw: null, format: 'legacy', ambiguous }, rawLines: [line], prefixLength: 1, sourceStart: lineIndex + 1 };
            records.push(current);
            if (message === 'Legacy ClientHello') pendingHello = current;
        } else if (current) current.rawLines.push(line);
    }
    return records;
}
