import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { analyzeTlsLog } from '../../assets/javautils/tls-parser.js';
import { readTlsRecords } from '../../assets/javautils/tls-log-records.js';
import { tlsObservedSequence, tlsDiagnosis, tlsCaptureCoverage, reconcileTlsSelection } from '../../assets/javautils/tls-sequence-model.js';

const line = (message, tid = 'A', time = '12:00:00.000') => `javax.net.ssl|DEBUG|${tid}|worker|2026-09-08 ${time} UTC|Handshake.java:1|${message}`;
const hello = () => line('Produced ClientHello handshake message');
const parse = (...parts) => analyzeTlsLog(parts.join('\n')).interactions;

test('JDK 27 TLS 1.2 client and server captures show both key exchanges at their original lines', () => {
    for (const [role, expected] of [
        ['client', [['ECDH ServerKeyExchange', 'Consumed', 135], ['ECDHE ClientKeyExchange', 'Produced', 171]]],
        ['server', [['ECDH ServerKeyExchange', 'Produced', 162], ['ECDHE ClientKeyExchange', 'Consumed', 198]]],
    ]) {
        const text = readFileSync(new URL(`./fixtures/runtime/jdk27-tlsv1.2-success-${role}.txt`, import.meta.url), 'utf8');
        const [interaction] = parse(text);
        assert.equal(interaction.outcome, 'success');
        const events = tlsObservedSequence(interaction).filter(event => event.title.includes('KeyExchange'));
        assert.deepEqual(events.map(event => [event.title, event.action, event.sourceLine]), expected);
        for (const event of events) {
            assert.equal(event.kind, 'handshake');
            assert.equal(interaction.rawLines[event.rawIndex], text.split(/\r?\n/)[event.sourceLine - 1]);
        }
    }
});

test('partial key exchange records preserve the observed algorithm and leave the outcome unknown', () => {
    for (const title of ['DH ServerKeyExchange', 'DH ClientKeyExchange', 'ECDH ServerKeyExchange',
        'ECDH ClientKeyExchange', 'ECDHE ClientKeyExchange', 'RSA ClientKeyExchange']) {
        for (const [verb, action] of [['Produced', 'Produced'], ['Consuming', 'Consumed']]) {
            const [interaction] = parse('app preamble', line(`${verb} ${title} handshake message (`));
            assert.equal(interaction.outcome, 'unknown');
            assert.equal(interaction.failureReason, null);
            assert.equal(tlsDiagnosis(interaction), 'No final outcome captured');
            const [event] = tlsObservedSequence(interaction);
            assert.deepEqual([event.title, event.action, event.sourceLine], [title, action, 2]);
        }
    }
});

test('only an explicit missing server Certificate diagnostic supports the specific verdict', () => {
    for (const algorithm of ['DH', 'ECDH']) {
        const reason = `No X.509 credentials negotiated for ${algorithm} ServerKeyExchange: missing Certificate`;
        for (const [records, sourceLine] of [
            [[line(`Fatal (UNEXPECTED_MESSAGE): ${reason} (`)], 2],
            [[line('Fatal (UNEXPECTED_MESSAGE): Handshake failed ('), `  "throwable": "javax.net.ssl.SSLProtocolException: (unexpected_message) ${reason}"`], 3],
        ]) {
            const [interaction] = parse(hello(), ...records, line('Sent fatal alert: unexpected_message'));
            assert.equal(interaction.outcome, 'failure');
            assert.equal(tlsDiagnosis(interaction), 'Missing server Certificate before ServerKeyExchange');
            const event = tlsObservedSequence(interaction).find(entry => entry.title.includes(reason));
            assert.equal(event.kind, 'failure');
            assert.equal(event.sourceLine, sourceLine);
            assert.ok(interaction.rawLines[event.rawIndex].includes(reason));
            assert.ok(interaction.warningHighlights.includes(interaction.rawLines[event.rawIndex]));
        }
    }
    for (const diagnostic of ['Fatal (UNEXPECTED_MESSAGE): Unexpected ServerKeyExchange handshake message.',
        'Fatal (UNEXPECTED_MESSAGE): Unexpected ServerHelloDone handshake message.', 'Received fatal alert: unexpected_message']) {
        const [interaction] = parse(hello(), line(diagnostic));
        assert.equal(interaction.outcome, 'failure');
        assert.equal(tlsDiagnosis(interaction), diagnostic);
    }
});

test('structured alert events match the parser outcome, origin and exact evidence even in truncated captures', () => {
    for (const verb of ['Received', 'Produced']) {
        const [it] = parse(hello(), line(`${verb} alert message (`), '"Alert": {', '"level": "fatal",', '"description": "certificate_unknown"');
        const event = tlsObservedSequence(it).at(-1);
        assert.equal(it.outcome, 'failure');
        assert.equal(event.kind, 'failure');
        assert.equal(event.action, verb);
        assert.equal(event.title, 'Fatal alert: certificate_unknown');
        assert.match(it.rawLines[event.rawIndex], /alert message/);
        assert.equal(event.sourceLine, 2);
    }
});

test('an alert payload outside the log envelope cannot establish a terminal result', () => {
    const diagnostic = ['"Alert": {', '"level": "fatal",', '"description": "certificate_unknown"', '}'];
    for (const header of [[line('Received alert message')], [line('Received alert message ('), ')']]) {
        const [i] = parse(hello(), ...header, ...diagnostic);
        assert.equal(i.outcome, 'unknown');
        assert.equal(tlsObservedSequence(i).at(-1).title, 'Alert (description not captured)');
        assert.ok(i.rawLines.includes(diagnostic[2]));
    }
});

test('sequences retain retries, duplicate messages and file order when clocks move backwards', () => {
    const [it] = parse(hello(), line('Consuming HelloRetryRequest handshake message'), hello(),
        line('Consuming server Finished handshake message', 'A', '11:59:59.000'), line('Consuming server Finished handshake message'));
    const events = tlsObservedSequence(it);
    assert.deepEqual(events.map(event => event.title), ['ClientHello', 'HelloRetryRequest', 'ClientHello', 'server Finished', 'server Finished']);
    assert.deepEqual(events.map(event => event.sourceLine), [1, 2, 3, 4, 5]);
    assert.equal(it.outcome, 'unknown');
    assert.match(tlsCaptureCoverage(it), /cannot be assigned reliably/);
    assert.equal(events[3].epochMillis < events[2].epochMillis, true);
});

test('interleaved thread records and body diagnostics retain physical source positions', () => {
    const text = ['application preamble', hello(), line('Produced ClientHello handshake message', 'B'),
        line('Fatal (CERTIFICATE_UNKNOWN): validation failed ('), 'javax.net.ssl.SSLHandshakeException: PKIX path building failed', ')',
        line('Received fatal alert: protocol_version', 'B')].join('\n');
    const it = analyzeTlsLog(text).interactions.find(item => item.tids.has('A'));
    const events = tlsObservedSequence(it);
    assert.equal(events[0].sourceLine, 2);
    assert.equal(events.at(-1).sourceLine, 5);
    assert.equal(it.rawLines[events.at(-1).rawIndex], text.split('\n')[4]);
});

test('expanded logger events link to their message field, not a different header field', () => {
    const text = '{\n"logger": "javax.net.ssl",\n"thread id": "A",\n"thread name": "worker",\n"time": "2026-09-08 12:00:00.000 UTC",\n"message": "Produced ClientHello handshake message"\n}';
    const [it] = parse(text);
    const [event] = tlsObservedSequence(it);
    assert.equal(event.sourceLine, 6);
    assert.match(it.rawLines[event.rawIndex], /"message":/);
});

test('post-handshake transport diagnostics stay separate from handshake failure', () => {
    const [it] = parse(hello(), line('Consuming server Finished handshake message'), line('Produced client Finished handshake message'),
        line('Handshake completed'), line('java.net.SocketException: Connection reset'));
    const event = tlsObservedSequence(it).at(-1);
    assert.equal(it.outcome, 'success');
    assert.equal(event.kind, 'transport');
    assert.equal(event.postHandshake, true);
    assert.equal(tlsDiagnosis(it), 'Local handshake completion observed');
});

test('a received fatal alert after local completion remains a failed interaction', () => {
    const [it] = parse(hello(), line('Consuming server Finished handshake message'), line('Produced client Finished handshake message'),
        line('Handshake completed'), line('Received fatal alert: certificate_required'));
    assert.equal(it.outcome, 'failure');
    assert.equal(tlsObservedSequence(it).at(-1).kind, 'failure');
    assert.equal(tlsObservedSequence(it).at(-1).action, 'Received');
    assert.equal(tlsObservedSequence(it).at(-1).postHandshake, true);
});

test('certificate-selection hints stay visible without asserting a failed handshake', () => {
    const [it] = parse(hello(), line('No X.509 cert selected for EC'), line('No available authentication scheme'),
        line('Consuming server Finished handshake message'), line('Produced client Finished handshake message'), line('Handshake completed'));
    assert.equal(it.outcome, 'success');
    const hints = tlsObservedSequence(it).filter(event => event.kind === 'hint');
    assert.equal(hints.length, 2);
    assert.deepEqual(hints.map(event => event.sourceLine), [2, 3]);
});

test('ambiguous legacy captures never project an attributable single-connection sequence', () => {
    const [it] = parse('first, WRITE: TLSv1.2 Handshake, length = 10\n*** ClientHello, TLSv1.2\nsecond, READ: TLSv1.2 Handshake, length = 10\n*** ServerHello, TLSv1.2\n*** Finished');
    assert.equal(it.correlationQuality, 'ambiguous-legacy');
    assert.deepEqual(tlsObservedSequence(it), []);
    assert.equal(tlsDiagnosis(it), 'Grouping uncertain');
    assert.match(tlsCaptureCoverage(it), /cannot be assigned reliably/);
});

test('missing and invalid clocks are explicit; partial captures do not invent stages', () => {
    const [it] = parse(line('Produced ClientHello handshake message').replace(' UTC|', ' CST|'));
    assert.equal(tlsObservedSequence(it)[0].epochMillis, null);
    assert.equal(tlsDiagnosis(it), 'No final outcome captured');
    assert.match(tlsCaptureCoverage(it), /ServerHello: not captured/);
    assert.deepEqual(tlsObservedSequence({ rawLines: [] }), []);
});

test('selection uses object identity, survives sorting, and cannot reuse an ID from another capture', () => {
    const first = { id: 1 }, second = { id: 2 }, replacement = { id: 1 };
    assert.equal(reconcileTlsSelection(first, [second, first]), first);
    assert.equal(reconcileTlsSelection(first, [second]), null);
    assert.equal(reconcileTlsSelection(first, [replacement]), null);
    assert.equal(reconcileTlsSelection(null, [second], true), second);
    assert.equal(reconcileTlsSelection(null, [], true), null);
});

test('all Java runtime fixtures preserve complete raw records and exact source spans', () => {
    const directory = new URL('./fixtures/runtime/', import.meta.url);
    const files = readdirSync(directory).filter(name => name.endsWith('.txt'));
    assert.equal(files.length, 70);
    for (const file of files) {
        const lines = readFileSync(new URL(file, directory), 'utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
            .map(line => line.replace(/\x1b\[[0-9;]*m/g, ''));
        lines[0] = lines[0].replace(/^\uFEFF/, '');
        for (const it of analyzeTlsLog(lines.join('\n')).interactions) {
            for (const record of it.observedRecords) {
                assert.deepEqual(it.rawLines.slice(record.rawStart, record.rawEnd),
                    lines.slice(record.sourceStart - 1, record.sourceStart - 1 + record.rawEnd - record.rawStart), file);
            }
            for (const event of tlsObservedSequence(it)) {
                assert.equal(it.rawLines[event.rawIndex], lines[event.sourceLine - 1], file);
                assert.ok(event.rawIndex >= 0 && event.rawIndex < it.rawLines.length, file);
            }
        }
    }
});

test('a standalone TLS key exchange is preserved without poisoning the following complete ClientHello interaction', () => {
    const raw = readFileSync(new URL('./fixtures/runtime/jdk27-tlsv1.2-success-client.txt', import.meta.url), 'utf8');
    const helloLine = raw.split(/\r?\n/).find(l => l.includes('Produced ClientHello handshake message'));
    const prefix = helloLine.split('|').slice(0, 6).join('|');
    const orphan = prefix + '|Produced ECDHE ClientKeyExchange handshake message';
    const text = orphan + '\n' + raw;
    const [partial, complete] = parse(text);
    assert.deepEqual([partial.outcome, complete.outcome], ['unknown', 'success']);
    assert.equal(partial.correlationQuality, 'thread-based');
    assert.equal(complete.correlationQuality, 'thread-based');
    const [record] = tlsObservedSequence(partial);
    assert.deepEqual([record.title, record.action, record.sourceLine], ['ECDHE ClientKeyExchange', 'Produced', 1]);
    const events = tlsObservedSequence(complete).filter(event => event.title.includes('KeyExchange'));
    assert.deepEqual(events.map(e => [e.title, e.action, e.sourceLine]), [
        ['ECDH ServerKeyExchange', 'Consumed', 136], ['ECDHE ClientKeyExchange', 'Produced', 172],
    ]);
    for (const e of events) assert.equal(complete.rawLines[e.rawIndex], text.split(/\r?\n/)[e.sourceLine - 1]);

    // Preserve the pre-existing conservative policy for an actual unfinished
    // handshake sharing the same JVM thread ID with the next ClientHello.
    const [unresolved, ambiguous] = parse(prefix + '|Produced ClientHello handshake message', raw);
    assert.deepEqual([unresolved.outcome, ambiguous.outcome], ['unknown', 'unknown']);
    assert.equal(ambiguous.correlationQuality, 'ambiguous-thread');
});

test('two unresolved key-exchange stages cannot lend their Finished to the next ClientHello on the same JVM thread', () => {
    const messages = [
        'Consuming ECDH ServerKeyExchange handshake message',
        'Produced ECDHE ClientKeyExchange handshake message',
        'Produced ClientHello handshake message',
        'Consuming ServerHello handshake message',
        'Produced client Finished handshake message',
        'Consuming server Finished handshake message',
    ];
    const raw = messages.map((message, i) => line(message, 'A', '12:00:00.00' + (i + 1))).join('\n');
    const result = analyzeTlsLog(raw);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.interactions.map(i => i.outcome), ['unknown', 'unknown']);
    assert.deepEqual(result.interactions.map(i => i.correlationQuality), ['ambiguous-thread', 'ambiguous-thread']);
    const [a, b] = result.interactions;
    assert.deepEqual(tlsObservedSequence(a).map(e => e.sourceLine), [1, 2]);
    assert.deepEqual(tlsObservedSequence(b).map(e => e.sourceLine), [3, 4, 5, 6]);
    for (const i of [a, b]) {
        assert.equal(i.direction, 'unknown');
        assert.equal(i.sawHandshakeFinished, false);
        assert.ok(i.correlationWarnings.length);
        for (const e of tlsObservedSequence(i)) {
            assert.equal(e.postHandshake, false);
            assert.equal(i.rawLines[e.rawIndex], raw.split('\n')[e.sourceLine - 1]);
        }
    }
});

test('the isolated client exchange exception requires a fresh ordered compatible exchange before Finished', () => {
    const old = line('Produced ECDHE ClientKeyExchange handshake message');
    const start = [hello(), line('Consuming ServerHello handshake message')];
    const end = [line('Produced client Finished handshake message'), line('Consuming server Finished handshake message')];
    for (const next of [
        [...start, ...end],
        [...start, line('Consuming ECDHE ClientKeyExchange handshake message'), ...end],
        [...start, ...end, line('Produced ECDHE ClientKeyExchange handshake message')],
    ]) {
        const pair = parse(old, ...next);
        assert.deepEqual(pair.map(i => i.outcome), ['unknown', 'unknown']);
        assert.deepEqual(pair.map(i => i.correlationQuality), ['ambiguous-thread', 'ambiguous-thread']);
    }
    const valid = parse(old, ...start, line('Produced ECDHE ClientKeyExchange handshake message'), ...end, line('Handshake completed'));
    assert.deepEqual(valid.map(i => i.outcome), ['unknown', 'success']);
    assert.deepEqual(valid.map(i => i.correlationQuality), ['thread-based', 'thread-based']);

    // The uncertainty must survive an additional ClientHello boundary.
    const three = parse(old, ...start, ...end, ...start, line('Produced ECDHE ClientKeyExchange handshake message'), ...end);
    assert.deepEqual(three.map(i => i.outcome), ['unknown', 'unknown', 'unknown']);
    assert.ok(three.every(i => i.correlationQuality === 'ambiguous-thread'));
});

test('an unresolved server exchange or multiple client exchanges are not isolated client fragments', () => {
    const follow = [hello(), line('Consuming ServerHello handshake message'), line('Produced ECDHE ClientKeyExchange handshake message'),
        line('Produced client Finished handshake message'), line('Consuming server Finished handshake message')];
    for (const preceding of [
        [line('Consuming ECDH ServerKeyExchange handshake message')],
        [line('Produced ECDHE ClientKeyExchange handshake message'), line('Produced ECDHE ClientKeyExchange handshake message')],
        [line('Produced ECDHE ClientKeyExchange handshake message'), line('Produced client Finished handshake message')],
    ]) {
        const pair = parse(...preceding, ...follow);
        assert.deepEqual(pair.map(i => i.outcome), ['unknown', 'unknown']);
        assert.ok(pair.every(i => i.correlationQuality === 'ambiguous-thread'));
    }
});

test('isolated ClientKeyExchange does not suppress complete TLS 1.3 or resumed TLS 1.2 outcomes in real client and server logs', () => {
    for (const [scenario, expected, version, basis] of [
        ['tlsv1.3-success', 'success', 'TLSv1.3', 'tls13-encrypted-extensions'],
        ['tlsv1.2-resumption', 'success', 'TLSv1.2', 'tls12-resumed-session-id'],
        ['tlsv1.3-untrusted', 'failure', 'TLSv1.3', 'tls13-encrypted-extensions'],
        ['tlsv1.2-success', 'success', 'TLSv1.2', 'full-client-key-exchange'],
    ]) for (const role of ['client', 'server']) {
        const file = readFileSync(new URL('./fixtures/runtime/jdk27-' + scenario + '-' + role + '.txt', import.meta.url), 'utf8');
        const verb = role === 'client' ? 'Produced' : 'Consuming';
        const hello = verb + ' ClientHello handshake message';
        const lines = file.split(/\r?\n/);
        const indices = lines.flatMap((line, i) => line.includes(hello) ? [i] : []);
        const input = scenario === 'tlsv1.2-resumption' ? lines.slice(indices[1]).join('\n') : file;
        const prefix = lines[indices[scenario === 'tlsv1.2-resumption' ? 1 : 0]].split('|').slice(0, 6).join('|');
        const original = analyzeTlsLog(input).interactions[0];
        assert.equal(original.outcome, expected, scenario + ' ' + role);
        const raw = prefix + '|' + verb + ' ECDHE ClientKeyExchange handshake message\n' + input;
        const report = analyzeTlsLog(raw);
        assert.deepEqual(report.interactions.map(i => i.outcome), ['unknown', expected], scenario + ' ' + role);
        const [fragment, fresh] = report.interactions;
        assert.equal(fragment.failureReason, null);
        assert.equal(fragment.correlationQuality, 'thread-based');
        assert.equal(fresh.correlationQuality, original.correlationQuality);
        assert.equal(fresh.failureReason, original.failureReason);
        assert.equal(fresh.tlsVersion, version);
        assert.equal(fresh.direction, original.direction);
        assert.equal(fresh.orphanBoundaryEvidence.basis, basis);
        assert.ok(fresh.orphanBoundaryEvidence.sourceLines.every(line => line > 1));
        const evidenceLines = fresh.orphanBoundaryEvidence.sourceLines.map(line => raw.split('\n')[line - 1]);
        assert.ok(evidenceLines.some(line => line.includes('ClientHello handshake message')));
        assert.ok(evidenceLines.some(line => line.includes('ServerHello handshake message')));
        if (basis === 'tls13-encrypted-extensions') assert.ok(evidenceLines.some(line => line.includes('EncryptedExtensions')));
        if (basis === 'tls12-resumed-session-id') assert.equal(evidenceLines.filter(line => /"session id"/.test(line)).length, 2);
        assert.equal(tlsObservedSequence(fragment)[0].sourceLine, 1);
        for (const event of tlsObservedSequence(fresh)) {
            assert.equal(fresh.rawLines[event.rawIndex], raw.split(/\r?\n/)[event.sourceLine - 1]);
        }
    }
});

test('TLS version and resumption evidence are ordered, negotiated and direction-compatible', () => {
    const orphan = line('Produced ECDHE ClientKeyExchange handshake message');
    const start = [hello(), line('Consuming ServerHello handshake message')];
    const finished = [line('Consuming server Finished handshake message'), line('Produced client Finished handshake message')];
    const ee = line('Consuming EncryptedExtensions handshake message');
    const v13 = line('Negotiated protocol version: TLSv1.3');
    const v12 = line('Negotiated protocol version: TLSv1.2');
    const cke = line('Produced ECDHE ClientKeyExchange handshake message');
    const certFailure = line('Fatal (CERTIFICATE_UNKNOWN): certificate validation failed');
    const sessionHello = (verb, type, id, version = 'TLSv1.2') => [
        line(verb + ' ' + type + 'Hello handshake message ('),
        '"' + type + 'Hello": {',
        '  "' + type.toLowerCase() + ' version": "' + version + '",',
        '  "session id": "' + id + '"',
        '}', ')',
    ];
    const id = '1234AABB';
    const clientHello = sessionHello('Produced', 'Client', id);
    const serverHello = sessionHello('Consuming', 'Server', id);
    const sameIds = [...clientHello, ...serverHello];
    const mismatchedIds = [...sessionHello('Produced', 'Client', id), ...sessionHello('Consuming', 'Server', '4321AABB')];
    const emptyIds = [...sessionHello('Produced', 'Client', ''), ...sessionHello('Consuming', 'Server', '')];
    for (const [name, records] of [
        ['offered TLS1.3 only', [...start, ee, ...finished]],
        ['version without TLS1.3 flight', [...start, v13, ...finished]],
        ['wrong EncryptedExtensions direction', [...start, v13, line('Produced EncryptedExtensions message'), ...finished]],
        ['version after Finished', [...start, ee, ...finished, v13]],
        ['EncryptedExtensions after Finished', [...start, v13, ...finished, ee]],
        ['contradictory versions', [...start, v13, v12, ee, ...finished]],
        ['TLS1.3 plus legacy key exchange', [...start, v13, cke, ee, ...finished]],
        ['fatal before fresh evidence', [...start, certFailure, v13, ee, ...finished]],
        ['ticket support only', [...start, v12, line('Stateless resumption supported'), ...finished]],
        ['different session IDs', [...mismatchedIds, v12, ...finished]],
        ['empty session IDs', [...emptyIds, v12, ...finished]],
        ['unnegotiated version', [...sameIds, ...finished]],
        ['TLS1.3 compatibility ID echo', [...sameIds, v13, ...finished]],
        ['resumed TLS1.2 plus EncryptedExtensions', [...sameIds, v12, ee, ...finished]],
        ['resumed TLS1.2 plus EncryptedExtensions before ServerHello', [...clientHello, ee, ...serverHello, v12, ...finished]],
        ['full TLS1.2 plus EncryptedExtensions', [...start, v12, cke, ee, ...finished.slice().reverse()]],
        ['explicit rejection', [...sameIds, v12, line('Session not resumed.'), ...finished]],
        ['full certificate flight', [...sameIds, v12, line('Consuming server Certificate handshake message'), ...finished]],
        ['abbreviated Finished wrong order', [...sameIds, v12, ...finished.slice().reverse()]],
    ]) {
        const pair = parse(orphan, ...records);
        assert.deepEqual(pair.map(i => i.outcome), ['unknown', 'unknown'], name);
        assert.ok(pair.every(i => i.correlationQuality === 'ambiguous-thread'), name);
        assert.equal(pair[1].orphanBoundaryEvidence, undefined, name);
    }
    const resumed = parse(orphan, ...sameIds, v12, ...finished, line('Handshake completed'));
    assert.deepEqual(resumed.map(i => i.outcome), ['unknown', 'success']);
    assert.equal(resumed[1].orphanBoundaryEvidence.basis, 'tls12-resumed-session-id');
    const tls13 = parse(orphan, ...start, v13, ee, ...finished, line('Handshake completed'));
    assert.deepEqual(tls13.map(i => i.outcome), ['unknown', 'success']);
    assert.equal(tls13[1].orphanBoundaryEvidence.basis, 'tls13-encrypted-extensions');
    const rejected = parse(orphan, ...start, v13, ee, certFailure);
    assert.deepEqual(rejected.map(i => i.outcome), ['unknown', 'failure']);
    assert.match(rejected[1].failureReason, /certificate validation failed/);
});

test('isolated TLS 1.2 exchange before TLS 1.3 preserves outcomes across JDKs and expanded logger records', () => {
    const fixtures = [
        ...[11, 17, 21, 25, 26].flatMap(major => ['client', 'server'].map(role => 'jdk' + major + '-tlsv1.3-success-' + role + '.txt')),
        ...['client', 'server'].map(role => 'jdk27-tlsv1.3-success-expand-' + role + '.txt'),
    ];
    for (const filename of fixtures) {
        const input = readFileSync(new URL('./fixtures/runtime/' + filename, import.meta.url), 'utf8');
        const verb = filename.endsWith('client.txt') ? 'Produced' : 'Consuming';
        const hello = readTlsRecords(input.split(/\r?\n/)).find(r => r.pl.msg.startsWith(verb + ' ClientHello'));
        assert.ok(hello, filename);
        const {tid, thread, tsRaw} = hello.pl;
        const orphan = 'javax.net.ssl|DEBUG|' + tid + '|' + thread + '|' + tsRaw + '|Handshake.java:1|' + verb + ' ECDHE ClientKeyExchange handshake message';
        const raw = orphan + '\n' + input;
        const original = analyzeTlsLog(input).interactions[0];
        const result = analyzeTlsLog(raw);
        assert.equal(original.outcome, 'success', filename);
        assert.deepEqual(result.interactions.map(i => i.outcome), ['unknown', 'success'], filename);
        const [fragment, fresh] = result.interactions;
        assert.equal(fresh.direction, original.direction, filename);
        assert.equal(fresh.tlsVersion, 'TLSv1.3', filename);
        assert.equal(fresh.orphanBoundaryEvidence.basis, 'tls13-encrypted-extensions', filename);
        assert.equal(tlsObservedSequence(fragment)[0].sourceLine, 1);
        for (const event of tlsObservedSequence(fresh)) {
            assert.equal(fresh.rawLines[event.rawIndex], raw.split(/\r?\n/)[event.sourceLine - 1], filename);
        }
    }
});
