import { TLS_KEY_EXCHANGE_MESSAGE } from './tls-core.js';
import { compactTlsInlineBody, TLS_BODY_TOKEN, TLS_HEX_DUMP_LINE } from './tls-log-records.js';

const HANDSHAKE = /^(Produced|Consuming)\s+(?:(client|server)\s+)?(ClientHello|ServerHello|HelloRetryRequest|EncryptedExtensions|CertificateRequest|CertificateVerify|Certificate|ChangeCipherSpec|Finished|NewSessionTicket|KeyUpdate|EndOfEarlyData)\b/i;
const RETRY_RANDOM = 'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c';
const VERSION = /^(?:TLS\s*v?\s*1(?:\.[0-3])?|SSLv3(?:\.0)?)$/i;
const GROUP_NAME = /^[a-z0-9][a-z0-9_. -]*(?:\(0x[0-9a-f]+\))?$/i;

export function normalizeTlsVersion(value) {
    const text = value?.trim();
    if (!text || !VERSION.test(text)) return null;
    if (/^ssl/i.test(text)) return 'SSLv3';
    const number = text.match(/1(?:\.[0-3])?$/)[0];
    return number === '1.0' ? 'TLSv1' : `TLSv${number}`;
}

export function tlsRecordEvidence(record, message, direction = 'local-observation', offset = null, rawValue = null) {
    const headerEnd = record.prefixLength - 1;
    const startLine = record.sourceStart + (offset ?? record.messageOffset ?? headerEnd);
    const endLine = offset == null ? record.sourceStart + headerEnd : startLine;
    return { startLine, endLine, message, direction, ...(rawValue != null ? { rawValue } : {}) };
}

// SSLLogger formats JSSE objects without strict JSON. Walk its quoted keys
// and delimiters so that identically named fields in sibling extensions or
// certificates cannot become observations for this field. Hex dump text is opaque.
function readBody(record, bodyEnd) {
    const { pl, rawLines, prefixLength } = record;
    const inline = pl.format === 'compact' ? compactTlsInlineBody(pl.msg) : null;
    const lines = rawLines.slice(prefixLength, bodyEnd);
    if (inline) lines.unshift(inline);
    const firstLine = prefixLength - Number(Boolean(inline));
    const root = { children: [] };
    const stack = [root];
    const expanded = pl.format === 'expanded';
    let envelopeClosed = expanded ? rawLines[bodyEnd]?.trim() === '}'
        : inline != null && (inline.endsWith(')') || bodyEnd < rawLines.length);
    for (const [index, raw] of lines.entries()) {
        const line = raw.trim();
        if (!line || TLS_HEX_DUMP_LINE.test(line)) continue;
        let member = null;
        for (const token of line.matchAll(TLS_BODY_TOKEN)) {
            const parent = stack.at(-1), offset = firstLine + index;
            if (token[1] !== undefined) {
                const text = line.slice(token.index + token[0].length).trimStart();
                const quoted = text.match(/^"((?:[^"\\]|\\.)*)"/);
                const container = /^[{\[]/.test(text);
                const value = container ? null : quoted ? quoted[1] : text.split(/[,}\]]/, 1)[0].trim();
                const name = token[1].toLowerCase().replace(/\s*\([\d,]+\)$/, '');
                const field = { name, value, offset, children: [] };
                parent.children.push(field);
                member = container ? field : null;
            } else if (['{', '['].includes(token[0])) {
                const node = member || { children: [], offset };
                if (!member) parent.children.push(node);
                node.open = token[0];
                node.start = [index, raw.indexOf(line) + token.index + 1];
                stack.push(node);
                member = null;
            } else if (['}', ']'].includes(token[0])) {
                if (stack.length === 1) {
                    if (expanded && token[0] === '}' && token.index === line.length - 1) envelopeClosed = true;
                    continue;
                }
                if ((token[0] === '}' ? '{' : '[') !== parent.open) return { root: {}, complete: false, lines };
                parent.end = [index, raw.indexOf(line) + token.index];
                stack.pop();
            }
        }
    }
    const parent = field(root, 'specifics') || root;
    return { root: parent, complete: stack.length === 1 && envelopeClosed, lines };
}

const fields = (node, name) => node?.children?.filter(child => child.name === name) || [];
const field = (node, name) => fields(node, name)[0];

function listText(node, lines) {
    if (!node?.start || !node.end || node.open !== '[' || node.children.length) return null;
    const [[first, column], [last, end]] = [node.start, node.end];
    if (first === last) return lines[first].slice(column, end);
    return [lines[first].slice(column), ...lines.slice(first + 1, last), lines[last].slice(0, end)].join(' ');
}

function tokens(text, valid) {
    if (text == null) return null;
    const values = text.trim() ? text.split(',').map(value => value.trim().replace(/^"([^"]+)"$/, '$1')) : [];
    return values.every(value => valid.test(value)) ? values : null;
}

function readLegacy(record, name, evidence) {
    const find = pattern => {
        for (const [offset, line] of record.rawLines.entries()) {
            const value = line.match(pattern)?.[1]?.trim();
            if (value) return { value, evidence: evidence(offset, value) };
        }
        return null;
    };
    if (name === 'clienthello') {
        const groups = find(/^Extension (?:elliptic_curves|supported_groups),\s*(?:curve names|named groups):\s*\{([^}]+)}\s*$/i);
        const offered = groups && tokens(groups.value, GROUP_NAME);
        return { groups: offered ? { ...groups, value: offered } : null,
            legacyVersion: find(/^\*\*\* ClientHello,\s*(\S+)/i),
            sni: find(/^Extension server_name,\s*server_name:\s*\[\s*type=host_name\s*\(\d+\),\s*value=([a-z0-9.-]+)\s*\]/i),
            complete: record.rawLines.some(line => /^\*\*\*\s*$/.test(line)) };
    }
    if (name === 'serverhello') return {
        legacyVersions: [find(/^\*\*\* ServerHello,\s*(\S+)/i)].filter(Boolean),
        cipherSuites: [find(/^Cipher Suite:\s*((?:TLS|SSL)_[a-z0-9_]+)/i)].filter(Boolean), complete: true,
    };
    if (name === 'serverkeyexchange') return {
        selectedGroups: [find(/^\s*(?:Named group|Curve):\s*([a-z0-9_.-]+)\s*$/i)].filter(Boolean),
    };
    if (name === 'certificate') {
        let cert = null;
        const certificates = [];
        for (const [offset, line] of record.rawLines.entries()) {
            if (/^chain\s*\[\d+\]\s*=/i.test(line)) {
                cert = {};
                certificates.push(cert);
            }
            const property = line.match(/^\s*(Subject|Issuer|Signature Algorithm|Subject Public Key(?: Algorithm)?):\s*(.+)$/i);
            const publicKey = line.match(/^\s*Key:\s+(?:Sun\s+)?(RSA|EC|DSA|Ed25519|Ed448) public key\b/i);
            if (cert && publicKey && !cert['subject public key']) {
                cert['subject public key'] = { value: publicKey[1], evidence: evidence(offset, publicKey[1]) };
            }
            if (!cert || !property || cert[property[1].toLowerCase()]) continue;
            cert[property[1].toLowerCase().replace(/public key algorithm$/, 'public key')] = {
                value: property[2], evidence: evidence(offset, property[2]),
            };
        }
        return { certificates, complete: record.rawLines.some(line => /^\*\*\*\s*$/.test(line)) };
    }
    return {};
}

export function readTlsHandshakeRecord(record, bodyEnd) {
    const { pl } = record;
    const message = pl.msg;
    const match = message.match(HANDSHAKE);
    const exchange = message.match(TLS_KEY_EXCHANGE_MESSAGE);
    const action = (match?.[1] || exchange?.[1])?.toLowerCase() || null;
    const role = match?.[2]?.toLowerCase() || null;
    const name = match?.[3] || exchange?.[2].split(/\s+/).at(-1)
        || (/^Legacy ClientHello\b/i.test(message) ? 'ClientHello' : /^Server Certificate message\b/i.test(message) ? 'Certificate' : null);
    if (!name) return null;

    const kind = name.toLowerCase();
    const direction = action === 'produced' ? 'local-to-peer' : action === 'consuming' ? 'peer-to-local' : 'local-observation';
    const evidence = (offset, rawValue) => tlsRecordEvidence(record, name, direction, offset, rawValue);
    const event = { kind, action, role: role || (/^Server Certificate message\b/i.test(message) ? 'server' : null), evidence: evidence() };
    if (pl.format === 'legacy') return { ...event, ...readLegacy(record, kind, evidence) };
    if (kind === 'finished') {
        const { root, complete } = readBody(record, bodyEnd);
        const verify = field(field(root, 'finished'), 'verify data');
        return { ...event, hasVerifyBody: Boolean(complete && verify?.end && verify.end[0] > verify.start[0]) };
    }
    if (!['clienthello', 'serverhello', 'helloretryrequest', 'encryptedextensions', 'certificate', 'certificateverify', 'serverkeyexchange'].includes(kind)) return event;

    const { root, complete, lines } = readBody(record, bodyEnd);
    const body = field(root, kind) || (kind === 'certificate' ? field(root, 'certificates')
        : kind === 'serverkeyexchange' ? root.children?.find(node => /^(?:ecdh |dh )?serverkeyexchange$/.test(node.name)) : null);
    const scalar = node => node?.value ? { value: node.value, evidence: evidence(node.offset, node.value) } : null;
    const list = (node, valid) => {
        const value = tokens(listText(node, lines) ?? node?.value?.match(/^\[(.*)\]$/)?.[1], valid);
        return value ? { value, evidence: evidence(node.offset, value) } : null;
    };
    const all = (node, key) => fields(node, key).map(scalar).filter(Boolean);
    const extensions = kind === 'encryptedextensions' ? body : field(body, 'extensions');
    const groupsExt = field(extensions, 'supported_groups');
    const versionsExt = field(extensions, 'supported_versions');
    const shareExt = field(extensions, 'key_share');
    const groups = list(field(groupsExt, 'named groups'), GROUP_NAME);
    const result = { ...event, complete: Boolean(complete && body?.end) };
    if (kind === 'clienthello') {
        const shares = field(shareExt, 'client_shares');
        const entries = (shares?.children || []).flatMap(node => all(node, 'named group'));
        const early = field(extensions, 'early_data');
        const sniNode = field(extensions, 'server_name');
        const sniLines = sniNode?.start ? lines.slice(sniNode.start[0] + 1, sniNode.end?.[0]) : [];
        const sniOffset = sniLines.findIndex(line => /^\s*type\s*=\s*host_name\s*\(\d+\)\s*,\s*value\s*=\s*[a-z0-9.-]+\s*$/i.test(line));
        const sni = sniOffset >= 0 ? sniLines[sniOffset].split('=').at(-1).trim() : null;
        return { ...result, groups, hasGroups: Boolean(groupsExt), shares: entries.length ? entries : shares?.end ? [] : null,
            sharesEvidence: shares ? evidence(shares.offset) : null,
            versions: list(field(versionsExt, 'versions'), VERSION),
            legacyVersion: scalar(field(body, 'client version')),
            sessionId: scalar(field(body, 'session id')),
            sni: sni ? { value: sni, evidence: evidence(sniNode.offset + sniOffset + 1, sni) } : null,
            pskModes: list(field(field(extensions, 'psk_key_exchange_modes'), 'ke_modes'), /^[a-z0-9_]+$/i),
            early: early ? evidence(early.offset) : null };
    }
    if (kind === 'serverhello' || kind === 'helloretryrequest') {
        const random = scalar(field(body, 'random'))?.value.replace(/\s/g, '').toLowerCase();
        const retry = kind === 'helloretryrequest' || random === RETRY_RANDOM;
        if (retry) return { ...result, kind: 'helloretryrequest', evidence: { ...result.evidence, message: 'HelloRetryRequest' },
            retryGroups: [...all(shareExt, 'selected group'), ...all(shareExt, 'selected_group'), ...all(shareExt, 'selected named group')] };
        const pskExtensions = fields(extensions, 'pre_shared_key');
        return { ...result,
            selectedVersions: fields(extensions, 'supported_versions').flatMap(node => [...fields(node, 'selected version'), ...fields(node, 'selected_version')].flatMap(value => {
                const versions = list(value, VERSION);
                return versions ? versions.value.map(text => ({ value: text, evidence: { ...versions.evidence, rawValue: text } })) : [scalar(value)].filter(Boolean);
            })),
            legacyVersions: all(body, 'server version'), cipherSuites: all(body, 'cipher suite'),
            selectedGroups: fields(extensions, 'key_share').flatMap(node => fields(node, 'server_share').flatMap(share => all(share, 'named group'))),
            hasKeyShare: fields(extensions, 'key_share').length > 0,
            hasPsk: pskExtensions.length > 0,
            selectedPsk: pskExtensions.flatMap(extension => [extension, ...fields(extension, 'presharedkey')])
                .flatMap(node => [...all(node, 'selected_identity'), ...all(node, 'selected identity')]),
            sessionId: scalar(field(body, 'session id')) };
    }
    if (kind === 'encryptedextensions') {
        const early = field(extensions, 'early_data');
        return { ...result, groups, early: early ? evidence(early.offset) : null };
    }
    if (kind === 'serverkeyexchange') return { ...result, selectedGroups: all(field(body, 'parameters'), 'named group'),
        signatures: all(field(body, 'digital signature'), 'signature algorithm') };
    if (kind === 'certificateverify') return { ...result, signatures: all(body, 'signature algorithm') };
    if (kind === 'certificate') {
        const list = field(body, 'certificate_list') || body;
        const nodes = [...fields(list, 'certificate'), ...(list?.children || []).filter(node => !node.name)
            .flatMap(node => fields(node, 'certificate'))];
        const certificates = nodes.map(node => Object.fromEntries(['subject', 'issuer', 'subject public key', 'signature algorithm']
            .map(key => [key, scalar(field(node, key))])));
        const empty = list?.value?.toLowerCase() === '<empty list>' || (list?.end && list.open === '[' && !list.children.length);
        return { ...result, certificates, empty: Boolean(empty) };
    }
    return result;
}
