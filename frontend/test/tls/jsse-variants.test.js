import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { tlsAiEvidence } from '../../assets/javautils/ai-evidence.js';
import { analyzeTlsLog } from '../../assets/javautils/tls-parser.js';
import { parseTsUtcMillis } from '../../assets/javautils/tls-log-records.js';
import { tlsObservedSequence } from '../../assets/javautils/tls-sequence-model.js';
import { matchTlsFailureReason } from '../../assets/javautils/tls-core.js';
import { explainIssueText } from '../../assets/javautils/tls-explanations.js';
import { serverCertificateDetailsText } from '../../assets/javautils/tls-view-model.js';
import { copyTlsSecuritySummary, tlsGroupSummary, tlsSecurityPresentation } from '../../assets/javautils/tls-security-copy.js';
import { renderTlsSecurityOverview } from '../../assets/javautils/tls-security-view.js';

// Real captures. Provenance and reproduction are in fixtures/review/README.txt.
const review = name => readFileSync(new URL(`./fixtures/review/${name}.txt`, import.meta.url), 'utf8');
const runtime = name => readFileSync(new URL(`./fixtures/runtime/${name}.txt`, import.meta.url), 'utf8');
const parse = text => analyzeTlsLog(text, { sourceName: 'capture.log' }).interactions;
const kinds = it => tlsObservedSequence(it).map(event => event.kind);
const overview = (it, key) => tlsSecurityPresentation(it.negotiation, null).overview.find(item => item.key === key)?.value;

// Synthetic records for combinations that no single capture contains.
const log = (message, caller = 'Handshake.java', thread = '30') =>
    `javax.net.ssl|DEBUG|${thread}|test-worker|2026-12-09 12:00:00.001 UTC|${caller}:1|${message}`;
const fatal = (message, throwable, caller = 'TransportContext.java') =>
    [log(`${message} (`, caller).replace('|DEBUG|', '|ERROR|'), '"throwable" : {', `  ${throwable}`,
        '  \tat java.base/sun.security.ssl.SSLSocketImpl.handleException(SSLSocketImpl.java:1683)}', '', ')'].join('\n');
const started = [log('Produced ClientHello handshake message'), log('Negotiated protocol version: TLSv1.3')];
const completed = [...started, log('Handshake completed')];
const only = (...lines) => { const found = parse(lines.join('\n')); assert.equal(found.length, 1); return found[0]; };

test('a real HelloRetryRequest stays in one handshake on both sides, also when the threads are reused', () => {
    const text = review('jdk27-tlsv1.3-hello-retry');
    // JSSE clients log the retry under the ServerHello message name.
    assert.match(text, /Consuming ServerHello handshake message \(\r?\n"HelloRetryRequest": \{/);
    for (const [source, count] of [[text, 2], [`${text}\n${text}`, 4]]) {
        const interactions = parse(source);
        assert.equal(interactions.length, count);
        for (const it of interactions) {
            const n = it.negotiation;
            assert.deepEqual([it.outcome, it.correlationQuality.startsWith('ambiguous')], ['success', false]);
            assert.deepEqual(n.clientHellos.map(hello => hello.flight), [1, 2]);
            assert.equal(n.retryGroup.value.name, 'secp256r1');
            assert.equal(n.selectedGroup.value.name, 'secp256r1');
            assert.deepEqual(n.clientHellos[1].shares.value.map(group => group.name), ['secp256r1']);
            assert.match(source.split('\n')[n.retryGroup.evidence[0].startLine - 1], /"selected group": \[secp256r1\]/);
            assert.equal(tlsObservedSequence(it).filter(event => event.title === 'HelloRetryRequest').length, 1);
            assert.equal(tlsObservedSequence(it).filter(event => event.title === 'ServerHello').length, 1);
        }
    }
});

test('a real connection reset after completion is transport evidence, not a failed handshake', () => {
    for (const name of ['jdk27-tlsv1.3-reset-after-completion', 'jdk27-tlsv1.2-reset-after-completion',
        'jdk27-tlsv1.3-reset-after-completion-expand']) {
        const text = review(name), [client, server] = parse(text);
        // The misleading shape: a dead socket is logged as a local fatal alert.
        assert.match(text, /Fatal \(UNEXPECTED_MESSAGE\): Connection reset/, name);
        assert.deepEqual([client.outcome, server.outcome], ['success', 'success'], name);
        assert.equal(client.failureReason, null, name);
        const issues = client.negotiation.handshake.postHandshakeIssues;
        assert.deepEqual(issues.map(issue => issue.key), ['connection_reset'], name);
        assert.match(text.split('\n')[issues[0].evidence.startLine - 1], /Connection reset/, name);
        assert.ok(kinds(client).includes('transport'), name);
        assert.ok(!kinds(client).includes('failure'), name);
    }
});

test('only transport causes are separated, and only after local completion', () => {
    const reset = fatal('Fatal (UNEXPECTED_MESSAGE): Connection reset', 'java.net.SocketException: Connection reset');
    // Windows and other systems localize the message. The exception class identifies it.
    const localized = fatal('Fatal (UNEXPECTED_MESSAGE): En etablerad anslutning avbröts',
        'java.net.SocketException: En etablerad anslutning avbröts');
    const older = fatal("Fatal (INTERNAL_ERROR): closing inbound before receiving peer's close_notify",
        "javax.net.ssl.SSLException: closing inbound before receiving peer's close_notify");
    for (const record of [reset, localized, older]) {
        const after = only(...completed, record);
        assert.deepEqual([after.outcome, kinds(after).includes('failure')], ['success', false], record);
        assert.ok(kinds(after).includes('transport'), record);
        const before = only(...started, record);
        assert.equal(before.outcome, 'failure', record);
        assert.ok(kinds(before).includes('failure'), record);
    }
    for (const verdict of [
        log('Received fatal alert: certificate_required'),
        fatal('Fatal (UNEXPECTED_MESSAGE): Received fatal alert: unexpected_message',
            'javax.net.ssl.SSLException: Received fatal alert: unexpected_message'),
        fatal('Fatal (BAD_RECORD_MAC): Tag mismatch', 'javax.crypto.AEADBadTagException: Tag mismatch'),
        fatal('Fatal (UNEXPECTED_MESSAGE): Unexpected handshake message: client_hello',
            'javax.net.ssl.SSLProtocolException: Unexpected handshake message\n  Caused by: java.net.SocketException: Connection reset'),
    ]) {
        const it = only(...completed, verdict);
        assert.equal(it.outcome, 'failure', verdict);
        assert.ok(kinds(it).includes('failure'), verdict);
    }
});

test('a legacy alert sent because of a dead socket follows the reset it reacts to', () => {
    const legacy = 'main, SEND TLSv1.2 ALERT:  fatal, description = unexpected_message';
    const reset = fatal('Fatal (UNEXPECTED_MESSAGE): Connection reset', 'java.net.SocketException: Connection reset');
    assert.equal(only(...completed, reset, log(legacy)).outcome, 'success');
    assert.equal(only(...completed, log(legacy)).outcome, 'failure');
});

// One JVM thread of a compact capture, as records.
const thread = (text, name) => text.split('\n').reduce((records, line) => {
    if (/^javax\.net\.ssl\|/.test(line) || !records.length) records.push(line);
    else records[records.length - 1] += `\n${line}`;
    return records;
}, []).filter(record => record.split('|')[3] === name);

test('a verified peer Finished completes TLS 1.2 when JSSE logs nothing before a later reset', () => {
    const text = review('jdk21-tlsv1.2-reset-after-completion'), [client] = parse(text);
    assert.deepEqual([client.outcome, client.failureReason], ['success', null]);
    assert.equal(client.negotiation.handshake.basis, 'legacy-peer-finished-verified');
    assert.deepEqual(client.negotiation.handshake.postHandshakeIssues.map(issue => issue.key), ['connection_reset']);
    assert.ok(!kinds(client).includes('failure'));
    const records = thread(text, 'main');
    const finished = records.findIndex(record => record.includes('Consuming server Finished'));
    assert.match(records[finished + 1], /handling exception/);
    assert.equal(only(...records.filter((record, index) => index !== finished)).outcome, 'failure');
    // Completion holds without the reset, and needs every part of the evidence.
    const exchange = records.slice(0, finished + 1);
    assert.equal(only(...exchange).outcome, 'success');
    for (const part of ['Consuming server Finished', 'Consuming ChangeCipherSpec', 'Produced ChangeCipherSpec', 'Produced client Finished']) {
        assert.equal(exchange.filter(record => record.includes(part)).length, 1, part);
        assert.equal(only(...exchange.filter(record => !record.includes(part))).outcome, 'unknown', part);
    }
    assert.equal(only(...exchange.slice(0, -1), exchange.at(-1).split('\n')[0].replace(/ \($/, '')).outcome, 'unknown');
});

test('a local Finished that ends the exchange needs evidence that it was sent', () => {
    // A real reset during the send: the record exists, but the peer never got it.
    const [unsent, server] = parse(review('jdk27-tlsv1.3-finished-not-sent'));
    assert.match(unsent.rawLines.join('\n'), /Produced client Finished[\s\S]*HandshakeOutStream\.flush/);
    assert.deepEqual([unsent.outcome, server.outcome], ['failure', 'failure']);
    // JDK 21 servers log nothing after their own Finished.
    const records = thread(review('jdk21-tlsv1.2-reset-after-completion'), 'probe-server');
    assert.match(records.at(-1), /Produced server Finished/);
    assert.equal(only(...records).outcome, 'unknown');
    const id = records[0].split('|')[2];
    const reset = frames => log(['Fatal (UNEXPECTED_MESSAGE): Connection reset (', '"throwable" : {', '  java.net.SocketException: Connection reset',
        ...frames.map(frame => `  \tat java.base/sun.security.ssl.${frame}(Source.java:1)`), '}', ')'].join('\n'), 'TransportContext.java', id);
    const read = 'SSLSocketImpl.readApplicationRecord', appRead = 'SSLSocketImpl$AppInputStream.read';
    const afterwards = only(...records, reset([read, appRead]));
    assert.deepEqual([afterwards.outcome, afterwards.negotiation.handshake.basis], ['success', 'jsse-application-read']);
    for (const frames of [[], ['HandshakeOutStream.flush', 'Finished$T12FinishedProducer.onProduceFinished'],
        // TLS through a TLS proxy: the outer socket reads while the inner one is in its handshake.
        [read, appRead, 'SSLSocketImpl.readHandshakeRecord', 'SSLSocketImpl.startHandshake']]) {
        assert.equal(only(...records, reset(frames)).outcome, 'failure', frames.join());
    }
});

test('a completed handshake that was interrupted says so, and when the server may have rejected it', () => {
    const interrupted = /^The connection was interrupted after the local handshake completed\./, rejected = /server can still reject/;
    for (const [name, records] of [['jdk27-tlsv1.3-reset-after-completion', 'main'], ['jdk21-tlsv1.2-reset-after-completion', 'main']]) {
        const it = only(...thread(review(name), records));
        assert.match(it.outcomeDetail, interrupted, name);
        // A session ticket shows acceptance, and a TLS 1.2 server Finished does too.
        assert.doesNotMatch(it.outcomeDetail, rejected, name);
    }
    const unticketed = thread(review('jdk27-tlsv1.3-reset-after-completion'), 'main').filter(record => !record.includes('NewSessionTicket'));
    assert.match(only(...unticketed).outcomeDetail, rejected);
    assert.equal(only(...completed).outcomeDetail ?? '', '');
    const evidence = tlsAiEvidence({ interactions: [only(...unticketed)], name: 'x' });
    assert.match(JSON.parse(evidence.summary).interactions[0].outcomeDetail, rejected);
});

test('TLS 1.2 without a named group states why instead of reporting missing evidence', () => {
    for (const [name, basis, summary, forwardSecrecy] of [
        ['jdk27-tlsv1.2-static-rsa', 'static-rsa', /RSA key transport/, false],
        ['jdk27-tlsv1.2-dhe', 'dhe', /DHE/, true],
    ]) for (const it of parse(review(name))) {
        assert.equal(it.outcome, 'success', name);
        assert.equal(it.negotiation.selectedGroup.basis, basis, name);
        assert.equal(it.negotiation.keyExchange.value, 'classical', name);
        assert.match(tlsGroupSummary(it.negotiation), summary, name);
        assert.match(overview(it, 'pqComponent'), /^None in this classical/, name);
        const headline = tlsSecurityPresentation(it.negotiation, null).headline;
        assert.equal(/without forward secrecy/.test(headline), !forwardSecrecy, name);
        assert.equal(tlsSecurityPresentation(it.negotiation, null).guidance.some(item => /hybrid-failed/.test(item.rule)), false, name);
    }
    const [full, resumed] = parse(runtime('jdk25-tlsv1.2-resumption-client'));
    assert.equal(full.negotiation.handshake.mode.value === 'resumption', false);
    assert.equal(full.negotiation.selectedGroup.value.name, 'x25519');
    assert.equal(resumed.negotiation.handshake.mode.value, 'resumption');
    assert.equal(resumed.negotiation.selectedGroup.basis, 'resumed-session');
    assert.equal(resumed.negotiation.authentication.server.signature.basis, 'resumed-session');
    assert.equal(serverCertificateDetailsText(resumed), 'Not sent. The session was resumed.');
});

test('AI evidence states why a group is absent instead of leaving it empty', () => {
    const facts = (name, read) => {
        const interactions = parse(read(name));
        return JSON.parse(tlsAiEvidence({ interactions, selected: interactions.at(-1), name }).summary).interactions[0].negotiatedSecurity;
    };
    const pick = ({ group, groupAbsentBecause, keyExchange, serverSignature, serverSignatureClass }) =>
        [group, groupAbsentBecause, keyExchange, serverSignature, serverSignatureClass];
    assert.deepEqual(pick(facts('jdk27-tlsv1.2-static-rsa', review)), [null, 'static-rsa', 'classical', null, 'not-applicable']);
    assert.equal(facts('jdk25-tlsv1.2-resumption-client', runtime).groupAbsentBecause, 'resumed-session');
    assert.deepEqual(pick(facts('jdk27-tlsv1.3-success-client', runtime)),
        ['X25519MLKEM768', null, 'hybrid', 'rsa_pss_rsae_sha256', 'classical']);
});

test('a real browser ClientHello with reserved GREASE values keeps its offered versions and groups', () => {
    const text = review('jdk21-chromium-153-server');
    assert.match(text, /\(D\)TLS-/);
    const it = parse(text).find(item => item.outcome === 'success');
    const [hello] = it.negotiation.clientHellos;
    assert.deepEqual(hello.versions.value.slice(1), ['TLSv1.3', 'TLSv1.2']);
    // JDK 21 has no name for the hybrid group and prints its code point.
    assert.deepEqual(hello.groups.value.map(group => group.name).slice(1), ['X25519MLKEM768', 'x25519', 'secp256r1', 'secp384r1']);
    assert.deepEqual(hello.shares.value.map(group => group.classification), ['unknown', 'hybrid', 'classical']);
    assert.equal(it.negotiation.selectedGroup.value.name, 'x25519');
    assert.deepEqual(it.negotiation.guidance.map(item => item.rule), ['classical-selected-after-hybrid-offer']);
});

test('JDK 8 and JDK 17 field names supply the same facts as later releases', () => {
    const [legacy] = parse(runtime('jdk8u252-tlsv1.2-mutual-client'));
    assert.equal(legacy.negotiation.selectedGroup.value.name, 'secp256r1');
    for (const side of ['server', 'client']) {
        const { scheme, classification } = legacy.negotiation.authentication[side].signature.value;
        assert.deepEqual([scheme, classification], ['SHA512withRSA', 'classical'], side);
    }
    const [certificate] = legacy.negotiation.authentication.server.certificate.value.certificates;
    assert.deepEqual([certificate.validUntil.value, certificate.names.value], ['Fri Sep 05 05:59:56 UTC 2036', ['DNS: localhost']]);
    // JDK 11 to 17 print the supported_groups list under the name "versions".
    const text = runtime('jdk17-tlsv1.3-success-client'), [it] = parse(text);
    assert.match(text, /"supported_groups \(10\)": \{\s+"versions": \[x25519/);
    assert.equal(it.negotiation.clientHellos[0].groups.value[0].name, 'x25519');
    assert.deepEqual(it.negotiation.clientHellos[0].versions.value, ['TLSv1.3']);
});

test('an offered hybrid group with TLS 1.2 selected is explained by the version', () => {
    const hello = [log('Produced ClientHello handshake message ('), '"ClientHello": {', '  "client version": "TLSv1.2",',
        '  "extensions": [', '    "supported_groups (10)": {', '      "named groups": [X25519MLKEM768, x25519]', '    },',
        '    "supported_versions (43)": {', '      "versions": [TLSv1.3, TLSv1.2]', '    }', '  ]', '}', ')'].join('\n');
    const answer = [log('Consuming ServerHello handshake message ('), '"ServerHello": {', '  "server version": "TLSv1.2",',
        '  "cipher suite": "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384(0xC030)",', '  "extensions": []', '}', ')'].join('\n');
    const it = only(hello, answer);
    assert.equal(it.tlsVersion, 'TLSv1.2');
    assert.deepEqual(it.negotiation.guidance.map(item => item.rule), ['older-version-selected-after-hybrid-offer']);
    for (const language of ['en', 'sv']) {
        const { guidance } = tlsSecurityPresentation(it.negotiation, null, language);
        assert.ok(guidance[0].text && guidance[0].check, language);
    }
});

test('server certificate validity and names are available outside the table', () => {
    const [client] = parse(review('jdk27-tlsv1.2-static-rsa'));
    assert.equal(serverCertificateDetailsText(client), ['Subject: CN=localhost', 'Issuer: CN=localhost',
        'Valid: 2026-12-22 10:41:43.000 CET – 2027-01-21 10:41:43.000 CET',
        'Subject alternative names: DNS: localhost, IP: 127.0.0.1'].join('\n'));
    assert.equal(serverCertificateDetailsText(only(...started)), 'Not captured');
});

test('every subject alternative name is listed, and a cut list is not shown as complete', () => {
    const text = review('jdk21-tlsv1.2-reset-after-completion');
    const names = source => parse(source)[0].negotiation.authentication.server.certificate.value.certificates[0].names;
    assert.deepEqual(names(text).value, ['DNS: localhost', 'OIDName: 1.2.3.4', 'URI: https://x.example/', 'DNS: b.example']);
    const list = /( *SubjectAlternativeName \[\n)(?: +(?:DNSName|OIDName|URIName): .*\n)+( *\]\n)/g;
    assert.equal(text.match(list).length > 1, true);
    assert.deepEqual(names(text.replace(list, '$1          CN=Directory, O=Example\n$2')).value, ['CN=Directory, O=Example']);
    const cut = text.split('\n').slice(0, text.split('\n').findIndex(line => line.includes('OIDName')) + 1);
    const server = parse(cut.join('\n')).find(it => it.direction === 'inbound');
    assert.match(serverCertificateDetailsText(server), /^Subject: CN=localhost\n[^]*\nSubject alternative names: Not captured$/);
    // A record too damaged to read is not an empty certificate list.
    assert.equal(serverCertificateDetailsText(parse(text.replace(list, '$1          DNSName: localhost\n'))[0]), 'Not captured');
    const legacy = runtime('jdk8u252-tlsv1.2-mutual-client');
    assert.deepEqual(names(legacy).value, ['DNS: localhost']);
    assert.equal(names(legacy.replace(/(SubjectAlternativeName \[\n *DNSName: localhost\n)\]/g, '$1')).status, 'missing');
});

test('certificate name failures without a DNS match have a specific explanation', () => {
    const ip = explainIssueText('Fatal (CERTIFICATE_UNKNOWN): No subject alternative names matching IP address 127.0.0.2 found');
    assert.equal(ip.key, 'No subject alternative names matching IP address');
    const none = only(...started, fatal('Fatal (CERTIFICATE_UNKNOWN): No subject alternative names present',
        'java.security.cert.CertificateException: No subject alternative names present'));
    assert.equal(none.outcome, 'failure');
    assert.equal(explainIssueText(none.failureReason).key, 'Certificate name mismatch');
    assert.equal(matchTlsFailureReason('java.security.cert.CertificateException: No subject alternative names present').text,
        'Certificate name mismatch: the certificate has no subject alternative names');
});

test('interactions are numbered by first record, not by the order in which they finish', () => {
    const at = (thread, message) => log(message, 'Handshake.java', thread);
    const interactions = parse([at('30', 'Produced ClientHello handshake message'), at('31', 'Produced ClientHello handshake message'),
        at('31', 'Handshake completed'), at('31', 'Produced ClientHello handshake message'), at('30', 'Handshake completed')].join('\n'));
    assert.deepEqual(interactions.map(it => [it.id, it.observedRecords[0].sourceStart]), [[1, 1], [2, 2], [3, 4]]);
});

test('unambiguous zone names are converted and names shared by several zones are not guessed', () => {
    const noon = Date.parse('2026-09-08T12:00:00Z'), hour = 3_600_000;
    for (const [zone, offset] of [['WEST', 1], ['EEST', 3], ['MSK', 3], ['KST', 9], ['SGT', 8], ['HKT', 8],
        ['AEST', 10], ['AEDT', 11], ['NZST', 12], ['NZDT', 13], ['CEST', 2], ['EDT', -4]]) {
        assert.equal(parseTsUtcMillis(`2026-09-08 12:00:00.000 ${zone}`), noon - offset * hour, zone);
    }
    // JDK 21 prints BST also for Bougainville and EET also for Amman. PST is Manila here: Los Angeles has PDT in September.
    for (const zone of ['CST', 'IST', 'BST', 'EET', 'PST', 'XYZ']) assert.equal(parseTsUtcMillis(`2026-09-08 12:00:00.000 ${zone}`), -1, zone);
    assert.equal(parseTsUtcMillis('2026-12-08 12:00:00.000 PST'), Date.parse('2026-12-08T20:00:00Z'));
});

test('one transport cause gives one issue, and TLS 1.0 has its full name', () => {
    const [it] = parse(review('jdk17-recovered-read-timeout'));
    const lines = it.negotiation.handshake.postHandshakeIssues.map(issue => issue.text);
    assert.equal(new Set(lines).size, lines.length);
    const [legacy] = parse(runtime('jdk8u252-tlsv1-success-client'));
    assert.equal(overview(legacy, 'version'), 'TLS 1.0');
});

// Findings of an independent review. Each rule needs its evidence, and nothing next to it.
const fields = (version, id, suite = 'TLS_RSA_WITH_AES_128_CBC_SHA(0x002F)') => [
    log(`Produced ClientHello handshake message (\n"ClientHello": {\n  "client version"      : "${version}",\n  "session id"          : "${id}",\n  "extensions"          : [\n  ]\n}\n)`),
    log(`Consuming ServerHello handshake message (\n"ServerHello": {\n  "server version"      : "${version}",\n  "session id"          : "${id}",\n  "cipher suite"        : "${suite}",\n  "extensions"          : [\n  ]\n}\n)`)];
const throwing = (message, body, caller = 'TransportContext.java', id) =>
    log(`${message} (\n"throwable" : {\n${body.map(line => `  ${line}`).join('\n')}}\n\n)`, caller, id);

test('only a failed read of application data by JSSE itself completes a handshake', () => {
    // Real: the client resets while a JDK 21 server, whose own Finished was last, waits for data.
    const text = review('jdk21-tlsv1.2-server-reset-after-completion'), records = thread(text, 'probe-server');
    const server = only(...records);
    assert.deepEqual([server.outcome, server.failureReason, server.negotiation.handshake.basis], ['success', null, 'jsse-application-read']);
    const proof = server.negotiation.handshake.completionEvidence.at(-1);
    assert.match(records.join('\n').split('\n')[proof.startLine - 1], /java\.net\.SocketException: Connection reset/);

    const last = records.findIndex(record => record.includes('Produced server Finished'));
    const exchange = records.slice(0, last + 1), id = records[0].split('|')[2];
    const socket = 'java.net.SocketException: Connection reset', at = frame => `\tat ${frame}(Source.java:1)`;
    const jsse = name => at(`java.base/sun.security.ssl.${name}`);
    const read = jsse('SSLSocketImpl.readApplicationRecord'), appRead = jsse('SSLSocketImpl$AppInputStream.read'), flush = jsse('HandshakeOutStream.flush');
    const outcome = (body, after = '') => only(...exchange, throwing('Fatal (UNEXPECTED_MESSAGE): Connection reset', body, undefined, id) + after).outcome;
    assert.equal(outcome([socket, jsse('SSLSocketInputRecord.read'), read, appRead, at('Server.run')]), 'success');
    // A JDK 8 compiler adds an accessor between the nested classes.
    assert.equal(outcome([socket, at('sun.security.ssl.SSLSocketImpl.readApplicationRecord'), at('sun.security.ssl.SSLSocketImpl.access$300'),
        at('sun.security.ssl.SSLSocketImpl$AppInputStream.read')]), 'success');
    for (const [name, body, after] of [
        ['after the message body', [socket, flush], `\n${read}\n${appRead}`],
        ['suppressed', [socket, flush, '\tSuppressed: java.io.IOException: x', read, appRead]],
        ['nested cause', [socket, flush, 'Caused by: java.net.SocketException: Connection reset', read, appRead]],
        ['another package', [socket, at('com.example.SSLSocketImpl.readApplicationRecord'), at('com.example.SSLSocketImpl$AppInputStream.read')]],
        ['another module', [socket, at('example/sun.security.ssl.SSLSocketImpl.readApplicationRecord'), at('example/sun.security.ssl.SSLSocketImpl$AppInputStream.read')]],
        ['no reading application', [socket, read]],
        // Renegotiation sends Finished from within an application read.
        ['write inside a read', [socket, flush, jsse('Finished$T12FinishedProducer.onProduceFinished'), read, appRead]],
        ['TLS inside TLS', [socket, read, appRead, jsse('SSLSocketInputRecord.read'), jsse('SSLSocketImpl.readHandshakeRecord'), jsse('SSLSocketImpl.startHandshake')]],
        ['not a socket error', ['javax.net.ssl.SSLException: Connection reset', read, appRead]],
    ]) assert.equal(outcome(body, after), 'failure', name);
    // The read replaces none of the evidence that a TLS version needs.
    for (const drop of ['Consuming client Finished', 'Consuming ChangeCipherSpec', 'Produced ChangeCipherSpec']) {
        assert.equal(only(...records.filter(record => !record.includes(drop))).outcome, 'failure', drop);
    }
    assert.equal(only(...started, log('Consuming ServerHello handshake message'), log('Consuming server Finished handshake message'),
        log('Produced client Finished handshake message'), throwing('Fatal (UNEXPECTED_MESSAGE): Connection reset', [socket, read, appRead])).outcome, 'failure');
});

test('an alert that names a TLS error is never explained away by a socket error', () => {
    const roles = [['Produced', 'Consuming'], ['Consuming', 'Produced']];
    for (const version of ['TLSv1.2', 'TLSv1.3']) for (const [client, server] of roles) {
        const done = [log(`${client} ClientHello handshake message`), log(`${server} ServerHello handshake message`),
            log(`Negotiated protocol version: ${version}`), log('Handshake completed')];
        for (const [message, exception] of [
            ['Fatal (BAD_RECORD_MAC): Connection reset'],
            ['Fatal (BAD_RECORD_MAC): Tag mismatch', 'java.net.SocketException: Connection reset'],
            ['Fatal (DECRYPT_ERROR): Finished verification failed', 'java.io.EOFException: EOF'],
            ['Fatal (CERTIFICATE_UNKNOWN): No subject alternative names present', 'java.net.SocketException: Broken pipe'],
            // JSSE prints the text of the exception. Another text is not a plain socket error.
            ['Fatal (UNEXPECTED_MESSAGE): Unexpected handshake message: client_hello', 'java.net.SocketException: Connection reset'],
            ['Fatal (UNEXPECTED_MESSAGE): Connection reset', 'javax.net.ssl.SSLHandshakeException: Connection reset'],
            ['Fatal (UNEXPECTED_MESSAGE): Bad state', 'javax.net.ssl.SSLProtocolException: Bad state\n  Caused by: java.net.SocketException: Connection reset'],
            ['Fatal (INTERNAL_ERROR): Connection reset', 'java.lang.RuntimeException: Connection reset'],
        ]) {
            const it = only(...done, exception ? throwing(message, [exception, '\tat x.Y.z(Y.java:1)']) : log(message));
            assert.equal(it.outcome, 'failure', `${version} ${client} ${message}`);
            assert.ok(kinds(it).includes('failure'), message);
            if (!/UNEXPECTED|INTERNAL/.test(message)) assert.equal(it.failureReason, message);
        }
        for (const text of ['Connection reset', 'Broken pipe (Write failed)', 'En etablerad anslutning avbröts av programvaran i värddatorn']) {
            const it = only(...done, throwing(`Fatal (UNEXPECTED_MESSAGE): ${text}`, [`java.net.SocketException: ${text}`, '\tat x.Y.z(Y.java:1)']));
            assert.deepEqual([it.outcome, kinds(it).includes('failure')], ['success', false], text);
        }
        // An exception without a stack or a message.
        for (const [text, exception] of [['Broken pipe (Write failed)', 'java.net.SocketException: Broken pipe (Write failed)'],
            ['a {b}', 'java.net.SocketException: a {b}'], ['null', 'java.io.EOFException'], ['null', 'java.nio.channels.ClosedChannelException']]) {
            for (const frames of [[], ['\tat x.Y.z(Y.java:1)']]) {
                const it = only(...done, throwing(`Fatal (UNEXPECTED_MESSAGE): ${text}`, [exception, ...frames]));
                assert.deepEqual([it.outcome, it.negotiation.handshake.postHandshakeIssues.length], ['success', 1], `${exception} ${frames.length}`);
            }
        }
    }
});

test('a ClientHello that contradicts the retry belongs to another connection', () => {
    const retry = thread(review('jdk27-tlsv1.3-hello-retry'), 'main');
    const second = retry.findIndex(record => record.includes('Produced ClientHello(HRR)'));
    const id = retry[0].split('|')[2];
    const other = thread(review('jdk27-tlsv1.3-reset-after-completion'), 'main').map(record => record.replace(/^((?:[^|]*\|){2})[^|]*/, `$1${id}`));
    const next = other.slice(other.findIndex(record => record.includes('Produced ClientHello')));
    const without = (records, name) => records.map(record => record.replace(new RegExp(`^ *"${name}" .*\\n`, 'gm'), ''));
    const changed = (from, to) => retry.map((record, index) => index === second ? record.replace(from, to) : record);
    const sessionId = retry[0].match(/"session id" +: "([0-9A-F]+)"/)?.[1] ?? retry.join('\n').match(/"session id" +: "([0-9A-F]+)"/)[1];
    for (const [name, records] of [
        ['another connection', [...retry.slice(0, second), ...next]],
        ['without a session ID', [...retry.slice(0, second), ...without(next, 'session id')]],
        ['with the same session ID', [...retry.slice(0, second), ...next.map(record => record.replace(/("session id" +: )"[0-9A-F]*"/, `$1"${sessionId}"`))]],
        // Without random and session ID the key share still is for another group.
        ['key share only', [...retry.slice(0, second), ...without(without(next, 'session id'), 'random')]],
        ['random', changed(/("random" +: ")[0-9A-F]{8}/, '$1DEADBEEF')],
    ]) {
        const found = parse(records.join('\n'));
        assert.ok(records.join('\n') !== retry.join('\n'), name);
        assert.equal(found.length, 2, name);
        for (const it of found) assert.deepEqual([it.outcome, it.correlationQuality], ['unknown', 'ambiguous-thread'], name);
        assert.ok(found[1].sawClientHello, name);
    }
    // A capture that lacks these fields does not contradict the retry.
    for (const name of ['random', 'session id']) assert.equal(only(...without(retry, name)).outcome, 'success', name);
    const named = host => log(`Produced ClientHello handshake message (\n"ClientHello": {\n  "extensions"          : [\n    "server_name (0)": {\n      type=host_name (0), value=${host}\n    }\n  ]\n}\n)`);
    const names = second => parse([named('a.example'), log('Consuming HelloRetryRequest handshake message'), named(second), log('Handshake completed')].join('\n'));
    assert.deepEqual(names('A.example').map(it => it.outcome), ['success']);
    assert.deepEqual(names('b.example').map(it => it.outcome), ['unknown', 'unknown']);
    // The final group must be the requested one.
    const mixed = only(...retry.map(record => record.includes('Consuming ServerHello') && !record.includes('"HelloRetryRequest"')
        ? record.replace(/("named group": )secp256r1/, '$1x25519') : record));
    assert.deepEqual([mixed.outcome, mixed.correlationQuality], ['unknown', 'ambiguous-thread']);
    assert.match(mixed.correlationWarnings.join(), /another group than the HelloRetryRequest/);
});

test('a real server thread that lost a client after HelloRetryRequest does not merge the next one', () => {
    const records = thread(review('jdk21-tlsv1.3-retry-abandoned'), 'main');
    assert.equal(records.filter(record => record.includes('Consuming ClientHello')).length, 2);
    const found = parse(records.join('\n'));
    assert.equal(found.length, 2);
    assert.ok(found.every(it => it.outcome === 'unknown' && it.negotiation.selectedGroup === undefined));
});

test('an alert is linked to the socket error directly before it, and to no other', () => {
    const reset = log('Fatal (UNEXPECTED_MESSAGE): Connection reset', 'TransportContext.java');
    const alert = (description, verb = 'Produced') => log(`${verb} alert message (\n"Alert": {\n  "level"      : "fatal",\n  "description": "${description}"\n}\n)`);
    const evidence = it => JSON.parse(tlsAiEvidence({ interactions: [it], name: 'x' }).summary).interactions[0];
    for (const between of [[], [log('Fatal: failed to send fatal alert UNEXPECTED_MESSAGE')], [log('WRITE: TLSv1.3 alert(unexpected_message), length = 2')]]) {
        const it = only(...completed, reset, ...between, alert('unexpected_message'));
        const events = tlsObservedSequence(it);
        assert.deepEqual([it.outcome, events.at(-1).kind, events.at(-1).title], ['success', 'transport', 'Fatal alert: unexpected_message']);
        assert.equal(new Set(events.map(event => event.sourceLine)).size, events.length);
        assert.equal(it.negotiation.handshake.postHandshakeIssues.length, 1);
        assert.ok(evidence(it).observedSequence.every(event => event.kind !== 'failure'));
        assert.equal(it.failureReason, null);
    }
    for (const [name, records] of [
        ['another alert', [alert('bad_record_mac')]],
        ['a received alert', [alert('unexpected_message', 'Received')]],
        ['later traffic', [log('Produced KeyUpdate handshake message'), alert('unexpected_message')]],
        ['later traffic, plain text', [log('Produced KeyUpdate handshake message'), log('Sent fatal alert: unexpected_message')]],
    ]) {
        const it = only(...completed, reset, ...records);
        assert.equal(it.outcome, 'failure', name);
        const events = tlsObservedSequence(it);
        assert.equal(events.at(-1).kind, 'failure', name);
        assert.equal(events.filter(event => event.sourceLine === events.at(-1).sourceLine).length, 1, name);
        assert.equal(evidence(it).outcome, 'failure', name);
    }
});

test('different causes in one record stay separate, and one cause stays one', () => {
    const it = only(...completed, throwing('Fatal (UNEXPECTED_MESSAGE): Connection reset', ['java.net.SocketException: Connection reset',
        '\tat x.Y.z(Y.java:1)', '\tSuppressed: java.net.SocketTimeoutException: Read timed out', 'Caused by: java.net.SocketException: Connection reset']));
    const issues = it.negotiation.handshake.postHandshakeIssues;
    assert.deepEqual(issues.map(issue => [issue.key, issue.relation]), [['connection_reset', undefined], ['socket_timeout', 'suppressed']]);
    for (const [index, expected] of [[0, /^ {2}java\.net\.SocketException/], [1, /Suppressed: java\.net\.SocketTimeoutException/]]) {
        assert.match(it.rawLines[issues[index].evidence.startLine - 1], expected);
    }
    for (const [language, label] of [['en', 'Suppressed exception'], ['sv', 'Undertryckt undantag']]) {
        assert.match(copyTlsSecuritySummary(it.negotiation, null, language), new RegExp(`${label}: SocketTimeoutException`));
        assert.match(renderTlsSecurityOverview(it.negotiation, null, language), new RegExp(`<li>${label}: SocketTimeoutException`));
    }
});

test('messages of a full handshake contradict a resumed session and another key exchange', () => {
    const finished = [log('Consuming server Finished handshake message'), log('Handshake completed')];
    for (const version of ['TLSv1', 'TLSv1.1', 'TLSv1.2']) {
        const hello = fields(version, 'aa');
        const resumed = only(...hello, ...finished).negotiation;
        assert.deepEqual([resumed.handshake.mode.value, resumed.selectedGroup.basis], ['resumption', 'resumed-session'], version);
        for (const message of ['Produced client Certificate handshake message', 'Produced client CertificateVerify handshake message',
            'Consuming CertificateRequest handshake message', 'Consuming ServerHelloDone handshake message']) {
            const full = only(...hello, log(message), ...finished);
            assert.notEqual(full.negotiation.handshake.mode.value, 'resumption', `${version} ${message}`);
            assert.equal(full.negotiation.selectedGroup.basis, undefined, `${version} ${message}`);
        }
        const exchange = (method, suite) => only(...fields(version, 'aa', suite), log(`Produced ${method} ClientKeyExchange handshake message`),
            log('Produced client Finished handshake message'), ...finished);
        for (const [method, suite, basis] of [['RSA', 'TLS_RSA_WITH_AES_128_CBC_SHA(0x002F)', 'static-rsa'],
            ['DH', 'TLS_DHE_RSA_WITH_AES_128_CBC_SHA(0x0033)', 'dhe'], ['ECDHE', 'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA(0xC013)', 'ecdhe']]) {
            const same = exchange(method, suite).negotiation.keyExchange;
            assert.deepEqual([same.value, same.basis], ['classical', basis], `${version} ${method}`);
            // JSSE writes ECDH for static ECDH, which has no forward secrecy.
            for (const other of ['RSA', 'DH', 'ECDHE', 'ECDH'].filter(name => name !== method)) {
                const it = exchange(other, suite), label = `${version} ${suite} ${other}`;
                assert.deepEqual([it.negotiation.keyExchange.status, it.negotiation.keyExchange.basis], ['inconsistent', undefined], label);
                assert.equal(it.negotiation.selectedGroup.basis, undefined, label);
                assert.equal(tlsGroupSummary(it.negotiation), 'Conflicting key exchange evidence', label);
                const security = JSON.parse(tlsAiEvidence({ interactions: [it], name: 'x' }).summary).interactions[0].negotiatedSecurity;
                assert.deepEqual([security.keyExchange, security.groupAbsentBecause], ['inconsistent', null], label);
                for (const [language, text] of [['en', 'Conflicting observations'], ['sv', 'Motstridiga observationer']]) {
                    const view = tlsSecurityPresentation(it.negotiation, null, language);
                    assert.equal(view.overview.find(item => item.key === 'groupClass').value, text, label);
                    assert.equal(view.headline, '', label);
                }
            }
        }
    }
});

test('a captured group does not hide that the messages name another key exchange', () => {
    const [it] = parse(review('jdk21-tlsv1.2-reset-after-completion').replaceAll('ECDHE ClientKeyExchange', 'RSA ClientKeyExchange'));
    assert.deepEqual([it.negotiation.selectedGroup.value.name, it.negotiation.keyExchange.status], ['x25519', 'inconsistent']);
    assert.equal(tlsGroupSummary(it.negotiation), 'Conflicting key exchange evidence');
    assert.doesNotMatch(tlsSecurityPresentation(it.negotiation, null, 'en').headline, /key exchange/i);
});

test('versions are not named groups, and unknown groups still are', () => {
    const text = runtime('jdk17-tlsv1.3-success-client');
    const groupsOf = list => parse(text.replace(/("supported_groups[^\n]*\r?\n\s*"versions"\s*:\s*)\[[^\]]*\]/g, `$1[${list}]`))[0].negotiation;
    for (const list of ['TLSv1.3, TLSv1.2', 'x25519, TLSv1.3', 'DTLSv1.2', 'SSLv3']) {
        const n = groupsOf(list);
        assert.notEqual(n.clientHellos[0].groups.status, 'observed', list);
        assert.ok(!n.guidance.some(item => item.rule === 'no-known-hybrid-offered'), list);
    }
    const names = 'x25519, UNDEFINED-NAMED-GROUP(2570), tlsFutureGroup1, X25519MLKEM768';
    assert.deepEqual(groupsOf(names).clientHellos[0].groups.value.map(group => group.name), names.split(', '));
});

test('a long run of diagnostics is read in linear time', () => {
    const timeout = log('java.net.SocketTimeoutException: Read timed out');
    const fastest = (head, count) => {
        const text = [...head, ...Array(count).fill(timeout)].join('\n');
        return Math.min(...[1, 2, 3].map(() => { const start = performance.now(); parse(text); return performance.now() - start; }));
    };
    // Four times the records. A search through all earlier diagnostics takes 12 to 17 times as long.
    for (const head of [completed, started]) assert.ok(fastest(head, 40_000) < 8 * Math.max(fastest(head, 10_000), 40));
});
