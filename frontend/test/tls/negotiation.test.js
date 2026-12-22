import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeTlsLog } from '../../assets/javautils/tls-parser.js';
import { tlsObservedSequence } from '../../assets/javautils/tls-sequence-model.js';
import { copyTlsSecuritySummary, tlsSecurityPresentation } from '../../assets/javautils/tls-security-copy.js';

const capture = name => readFileSync(new URL(`./fixtures/runtime/${name}.txt`, import.meta.url), 'utf8');

// Synthetic SSLLogger records for edge cases not present in the real captures.
// Header, extension nesting and direction match the compact SunJSSE output.
const log = (message, tid = '30', caller = 'Handshake.java') =>
    `javax.net.ssl|DEBUG|${tid}|test-worker|2026-12-09 12:00:00.001 UTC|${caller}:1|${message}`;
const payload = (message, body, tid, caller) => [log(`${message} (`, tid, caller), body, ')'].join('\n');
const expandedPayload = (message, body) => ['{', '  "logger": "javax.net.ssl",', '  "thread id": "30",',
    '  "thread name": "test-worker",', '  "time": "2026-12-09 12:00:00.001 UTC",',
    `  "message": ${JSON.stringify(message)}${body == null ? '' : ','}`,
    ...(body == null ? [] : ['  "specifics": [', body, '  ]']), '}'].join('\n');
const client = ({ tid, groups = 'X25519MLKEM768, x25519', share = 'x25519', extra = '' } = {}) => payload(
    'Produced ClientHello handshake message', `"ClientHello": {
  "client version": "TLSv1.2",
  "session id": "A1B2",
  "extensions": [
    "supported_groups (10)": {
      "named groups": [${groups}]
    },
    "supported_versions (43)": {
      "versions": [TLSv1.3, TLSv1.2]
    },
    "key_share (51)": {
      "client_shares": [
        {
          "named group": ${share}
          "key_exchange": {
            0000: 7E 7D 22 5B 7B
          }
        }
      ]
    },
    "psk_key_exchange_modes (45)": { "ke_modes": [psk_dhe_ke, psk_ke] }${extra}
  ]
}`, tid);
const server = ({ tid, group = 'X25519MLKEM768', cipher = 'TLS_AES_256_GCM_SHA384', psk = '', extra = '' } = {}) => payload(
    'Consuming ServerHello handshake message', `"ServerHello": {
  "server version": "TLSv1.2",
  "session id": "A1B2",
  "cipher suite": "${cipher}(0x1302)",
  "extensions": [
    "supported_versions (43)": {
      "selected version": [TLSv1.3]
    }${group ? `,
    "key_share (51)": {
      "server_share": {
        "named group": ${group}
        "key_exchange": {
          0000: 5B 7D 7B 22 7E
        }
      }
    }` : ''}${psk}${extra}
  ]
}`, tid);
const retry = ({ roundTrip = false, tid = '30' } = {}) => payload(
    // JSSE clients keep the ServerHello message name. The body names the retry.
    roundTrip ? 'Consuming ServerHello handshake message' : 'Consuming HelloRetryRequest handshake message',
    `"HelloRetryRequest": {
  "random": "CF21AD74E59A6111BE1D8C021E65B891C2A211167ABB8C5E079E09E2C8A8339C",
  "extensions": [
    "supported_versions (43)": { "selected version": [TLSv1.3] },
    "key_share (51)": { "selected group": [x25519] }
  ]
}`, tid);
const parsed = (...lines) => analyzeTlsLog(lines.join('\n'), { sourceName: 'capture.log' });
const one = (...lines) => parsed(...lines).interactions[0];
const chosenPsk = `,
    "pre_shared_key (41)": {
      "PreSharedKey": {
        "selected_identity": "0x0000",
      }
    }`;
const finished = [log('Consuming server Finished handshake message', '30', 'Finished.java'), log('Produced client Finished handshake message', '30', 'Finished.java')];
const complete = log('Handshake completed');
const missing = fact => assert.equal(fact.status, 'missing');

test('real classic and hybrid SunJSSE captures have the same cipher with different selected groups', () => {
    for (const [fixture, expectedGroup, type] of [
        ['jdk25-tlsv1.3-success-client', 'x25519', 'classical'],
        ['jdk27-tlsv1.3-success-client', 'X25519MLKEM768', 'hybrid'],
        ['jdk27-tlsv1.3-success-expand-client', 'X25519MLKEM768', 'hybrid'],
    ]) {
        const text = capture(fixture), i = one(text), n = i.negotiation;
        assert.deepEqual([i.outcome, i.tlsVersion, i.cipherSuite], ['success', 'TLSv1.3', 'TLS_AES_256_GCM_SHA384']);
        assert.deepEqual([n.protocol.legacy.value, n.protocol.legacyCompatibility], ['TLSv1.2', true]);
        assert.deepEqual(n.cipherSuite.value, { name: i.cipherSuite, encryption: 'AES-256-GCM', keyScheduleHash: 'SHA-384' });
        assert.equal(n.selectedGroup.value.name, expectedGroup);
        assert.equal(n.keyExchange.value, type);
        assert.equal(n.selectedGroup.value.postQuantum, type === 'hybrid' ? 'ML-KEM-768' : null);
        assert.equal(n.handshake.status, 'completed');
        assert.equal(n.authentication.server.certificate.value.certificates[0].publicKey.value, 'RSA');
        assert.equal(n.authentication.server.certificate.value.certificates[0].signature.value, 'SHA256withRSA');
        assert.equal(n.authentication.server.signature.value.scheme, 'rsa_pss_rsae_sha256');
        assert.equal(n.authentication.server.signature.value.classification, 'classical');
        assert.equal(n.scope.perspective.value, 'client');
        assert.equal(n.scope.sni.value, 'localhost');
        missing(n.scope.remoteAddress);
        const lines = text.split(/\r?\n/);
        const evidence = n.selectedGroup.evidence[0];
        assert.equal(evidence.message.toLowerCase(), 'serverhello');
        assert.equal(evidence.direction, 'peer-to-local');
        assert.match(lines[evidence.startLine - 1], new RegExp(`"named group": "?${expectedGroup}`, 'i'));
        assert.equal(n.scope.sourceName, 'capture.log');
    }
});

test('offers and shares preserve order, and a classic server choice has no inferred cause', () => {
    const n = one(client(), server({ group: 'x25519' })).negotiation;
    assert.deepEqual(n.clientHellos[0].groups.value.map(group => group.name), ['X25519MLKEM768', 'x25519']);
    assert.deepEqual(n.clientHellos[0].shares.value.map(group => group.name), ['x25519']);
    assert.deepEqual(n.clientHellos[0].versions.value, ['TLSv1.3', 'TLSv1.2']);
    assert.equal(n.keyExchange.value, 'classical');
    assert.deepEqual(n.guidance.map(item => item.rule), ['classical-selected-after-hybrid-offer']);
    assert.equal(n.handshake.status, 'incomplete');
    const only = one(client()).negotiation;
    missing(only.selectedGroup);
    missing(only.protocol.selected);
    missing(only.psk.selection);
    assert.equal(only.guidance[0].rule, 'hybrid-offered-no-selection');
});

test('hash and cipher selection are independent of group classification', () => {
    const n = one(client(), server({ cipher: 'TLS_CHACHA20_POLY1305_SHA256' })).negotiation;
    assert.equal(n.keyExchange.value, 'hybrid');
    assert.equal(n.cipherSuite.value.encryption, 'ChaCha20-Poly1305');
    assert.equal(n.cipherSuite.value.keyScheduleHash, 'SHA-256');
});

test('group registry handles aliases and draft Kyber without classifying substrings', () => {
    for (const [name, canonical, type] of [
        ['x25519mLKEM768', 'X25519MLKEM768', 'hybrid'],
        ['secp256R1Mlkem768', 'SecP256r1MLKEM768', 'hybrid'],
        ['SecP384r1MLKEM1024', 'SecP384r1MLKEM1024', 'hybrid'],
        ['P-256', 'secp256r1', 'classical'],
        ['FFDHE8192', 'ffdhe8192', 'classical'],
        ['X25519Kyber768Draft00', 'X25519Kyber768Draft00', 'unknown'],
        ['x25519mlkem768-extra', 'x25519mlkem768-extra', 'unknown'],
    ]) {
        const n = one(client(), server({ group: name })).negotiation;
        assert.equal(n.selectedGroup.value.name, canonical);
        assert.equal(n.selectedGroup.value.classification, type);
        assert.equal(n.selectedGroup.evidence[0].rawValue, name);
        if (type === 'unknown') assert.equal(n.keyExchange.status, 'unknown');
    }
});

test('retry requests leave the final group unset, and each ClientHello has its own flight and evidence', () => {
    for (const roundTrip of [false, true]) {
        const [first, hrr, second] = [client(), retry({ roundTrip }), client({ share: 'x25519' })];
        const partial = one(first, hrr).negotiation;
        assert.equal(partial.retryGroup.value.name, 'x25519');
        missing(partial.selectedGroup);
        missing(partial.protocol.selected);
        const result = parsed(first, hrr, second, server({ group: 'x25519' }));
        assert.equal(result.interactions.length, 1);
        const [i] = result.interactions, n = i.negotiation;
        assert.deepEqual(n.clientHellos.map(item => item.flight), [1, 2]);
        assert.equal(n.retryGroup.evidence[0].startLine < n.selectedGroup.evidence[0].startLine, true);
        assert.deepEqual(tlsObservedSequence(i).map(event => event.title), ['ClientHello', 'HelloRetryRequest', 'ClientHello', 'ServerHello']);
    }
});

test('PSK and early data remain separate from the newly selected group', () => {
    const text = [client(), server({ group: null, psk: chosenPsk })].join('\n');
    const withNoShare = one(text).negotiation;
    assert.equal(withNoShare.psk.selection.value, 0);
    const [identity] = withNoShare.psk.selection.evidence;
    assert.match(text.split('\n')[identity.startLine - 1], /"selected_identity": "0x0000"/);
    assert.equal(withNoShare.psk.origin.status, 'unknown');
    assert.equal(withNoShare.keyExchange.status, 'not-applicable');
    assert.equal(withNoShare.handshake.mode.value, 'psk');
    const flat = one(client(), server({ psk: ',\n    "pre_shared_key (41)": { "selected_identity": "0x0000" }' })).negotiation;
    assert.equal(flat.psk.selection.value, 0);
    const conflictingPsk = chosenPsk.replace('"PreSharedKey": {', '"selected_identity": "0x0001", "PreSharedKey": {');
    const conflicting = one(client(), server({ psk: conflictingPsk })).negotiation;
    assert.deepEqual(conflicting.psk.selection.candidates, [1, 0]);
    assert.equal(conflicting.psk.selection.status, 'inconsistent');
    const malformed = one(client(), server({ group: null, psk: ',\n    "pre_shared_key (41)": { "selected_identity": "invalid" }' })).negotiation;
    assert.equal(malformed.psk.selection.status, 'unknown');
    assert.equal(malformed.psk.origin.status, 'unknown');
    assert.doesNotMatch(copyTlsSecuritySummary(malformed, null, 'en'), /PSK selected\. Origin/);
    const onlyModes = one(client(), server(), ...finished, log('Consuming NewSessionTicket message')).negotiation;
    assert.notEqual(onlyModes.psk.selection.status, 'observed');
    assert.notEqual(onlyModes.handshake.mode.value, 'resumption');
    const n = one(client({ extra: ',\n    "early_data (42)": { <empty> }' }),
        log('Produced early data (1 bytes)'), server({ psk: chosenPsk }),
        payload('Consuming EncryptedExtensions handshake message', '"EncryptedExtensions": ["early_data (42)": { <empty> }]'),
        log('Resuming session:  (', '30', 'PreSharedKeyExtension.java'), ...finished, complete).negotiation;
    assert.equal(n.psk.origin.value, 'resumption');
    assert.equal(n.keyExchange.value, 'hybrid');
    assert.equal(n.earlyData.offer.value, 'offered');
    assert.equal(n.earlyData.acceptance.value, 'accepted');
    assert.equal(n.earlyData.payload.value, 'observed');
    assert.match(copyTlsSecuritySummary(n, null, 'en'), /A later hybrid selection|Early.data payload/);
});

test('only valid TLS 1.3 success evidence completes a handshake; verification and closure remain separate', () => {
    const outer = log('READ: TLSv1.2 application_data, length = 200');
    for (const input of [[outer], [client(), server(), ...finished, outer], [client(), server(), log('Session initialized: Session(1)')]]) {
        assert.equal(one(...input).negotiation.handshake.status, 'incomplete');
    }
    const fragmented = one(client(), server(), ...finished, log('The Finished message cannot be verified.'));
    assert.equal(fragmented.outcome, 'failure');
    assert.equal(fragmented.negotiation.keyExchange.value, 'hybrid');
    const closing = one(client(), server(), ...finished, complete,
        payload('SSLSocket duplex close failed. Exception details:', '"throwable": {\n  java.net.SocketException: Socket is closed\n}', '30', 'SSLSocketImpl'));
    assert.equal(closing.outcome, 'success');
    assert.equal(closing.negotiation.handshake.postHandshakeIssues.at(-1).key, 'socket_close_error');
    assert.equal(tlsObservedSequence(closing).at(-1).kind, 'transport');
    assert.equal(tlsObservedSequence(closing).at(-1).sourceLine, closing.negotiation.handshake.postHandshakeIssues.at(-1).evidence.startLine);
    const failure = one(capture('jdk27-tlsv1.3-untrusted-client')).negotiation;
    assert.equal(failure.handshake.status, 'failed');
    assert.equal(failure.selectedGroup.value.name, 'X25519MLKEM768');
    assert.equal(failure.validation.trust.value, 'rejected');
    assert.equal(failure.guidance[0].rule, 'hybrid-failed');
    const alert = one(client(), server(), complete, log('Received fatal alert: handshake_failure'));
    assert.equal(alert.outcome, 'failure');
    assert.ok(alert.negotiation.handshake.completionEvidence.length);
});

test('real TLS 1.3 application keys complete both sides before any session ticket', () => {
    for (const [side, direction] of [['client', 'write'], ['server', 'read']]) {
        for (const expanded of [false, true]) {
            const fixture = `jdk27-tlsv1.3-success${expanded ? '-expand' : ''}-${side}`;
            const lines = capture(fixture).split(/\r?\n/);
            const keyLine = lines.findLastIndex(line => line.includes(`KeyLimit ${direction} side:`));
            const beforeTicket = lines.slice(0, keyLine + (expanded ? 3 : 2));
            assert.match(lines[keyLine + 1], /^countdown value = \d+/);
            const variants = expanded ? [beforeTicket, beforeTicket.map(line => line.trimStart())] : [beforeTicket];
            for (const variant of variants) {
                const source = variant.join('\n');
                assert.doesNotMatch(source, /(?:Produced|Consuming) NewSessionTicket/);
                const i = one(source);
                const { handshake } = i.negotiation;
                assert.deepEqual([i.outcome, handshake.status, handshake.basis],
                    ['success', 'completed', 'tls13-application-keys'], fixture);
                const { startLine, endLine } = handshake.completionEvidence.at(-1);
                assert.deepEqual([startLine, endLine], [keyLine + 1, keyLine + (expanded ? 2 : 1)], fixture);
                assert.ok(i.rawLines.includes(lines[keyLine + 1]), fixture);
            }
            if (expanded) {
                const incomplete = beforeTicket.filter((line, index) => index !== keyLine + 1);
                const later = log('Negotiated protocol version: TLSv1.3');
                const truncated = one(...incomplete, later);
                assert.equal(truncated.negotiation.handshake.status, 'incomplete', fixture);
                assert.ok(truncated.observedRecords.some(record => record.message === 'Negotiated protocol version: TLSv1.3'), fixture);
                assert.ok(truncated.rawLines.includes(lines[keyLine]), fixture);
                beforeTicket[keyLine] = beforeTicket[keyLine].replace(`KeyLimit ${direction}`, `KeyLimit ${side === 'client' ? 'read' : 'write'}`);
                assert.equal(one(...beforeTicket).negotiation.handshake.status, 'incomplete', fixture);
            }
        }
    }
});

test('protocol conflicts and incomplete or mis-scoped fields preserve uncertainty', () => {
    const value = one(client(), server(), log('Negotiated protocol version: TLSv1.2')).negotiation;
    assert.equal(value.protocol.selected.status, 'inconsistent');
    assert.deepEqual(new Set(value.protocol.selected.candidates), new Set(['TLSv1.2', 'TLSv1.3']));
    assert.equal(value.keyExchange.status, 'inconsistent');
    assert.equal(tlsSecurityPresentation(value, null).overview.find(item => item.key === 'pqComponent').value, 'Conflicting observations');
    const unrelated = ',\n    "unknown extension (244)": { "selected version": [TLSv1.2], "named group": X25519MLKEM768 }';
    const actual = one(client(), server({ group: 'x25519', extra: unrelated })).negotiation;
    assert.equal(actual.protocol.selected.value, 'TLSv1.3');
    assert.equal(actual.selectedGroup.value.name, 'x25519');
    const truncated = one(client(), server().split('    "key_share')[0]).negotiation;
    assert.equal(truncated.protocol.selected.value, 'TLSv1.3');
    missing(truncated.selectedGroup);
    const fake = one(client(), payload('Consuming ServerHello handshake message', '"ServerHello": {}')
        + '\n"ServerHello": { "extensions": ["supported_versions (43)": {"selected version": [TLSv1.3]}] }').negotiation;
    missing(fake.protocol.selected);
});

test('ServerHello selection uses only the open logger envelope and preserves unscoped raw lines', () => {
    const [header, ...body] = server().split('\n');
    const expanded = expandedPayload('Consuming ServerHello handshake message');
    const expandedWithNote = expandedPayload('Consuming ServerHello handshake message',
        `  "note": ${JSON.stringify('Opaque text with an escaped " and unmatched [ {')}`);
    const indentedClose = record => record.replace(/\n}$/, '\n  }');
    const trailingRoot = expandedWithNote.replace(/\n  \]\n}$/, '\n  ] }');
    for (const empty of [header.slice(0, -2), `${header}\n)`, expanded,
        indentedClose(expanded), indentedClose(expandedWithNote), trailingRoot]) {
        const i = one(client(), empty, ...body, complete);
        const n = i.negotiation;
        assert.deepEqual([i.tlsVersion, i.cipherSuite], [null, null]);
        for (const fact of [n.protocol.selected, n.cipherSuite, n.selectedGroup, n.keyExchange]) missing(fact);
        assert.ok(body.every(line => i.rawLines.includes(line)));
        assert.doesNotMatch(copyTlsSecuritySummary(n, null, 'en'), /TLS 1.3 with hybrid|ML-KEM-768/);
    }
    const inline = `${header}${body[0]}\n${body.slice(1).join('\n')}`;
    const closedInline = log('Consuming ServerHello handshake message ("ServerHello": {"server version":"TLSv1.2", "extensions":[]})');
    for (const message of [server(), inline]) {
        const source = [client(), message, complete].join('\n');
        const i = one(source);
        assert.deepEqual([i.tlsVersion, i.cipherSuite], ['TLSv1.3', 'TLS_AES_256_GCM_SHA384']);
        assert.equal(i.negotiation.selectedGroup.value.name, 'X25519MLKEM768');
        const { startLine } = i.negotiation.selectedGroup.evidence[0];
        assert.match(source.split('\n')[startLine - 1], /"named group": X25519MLKEM768/);
    }
    const i = one(client(), closedInline, ...body, complete);
    assert.equal(i.tlsVersion, 'TLSv1.2');
    missing(i.negotiation.selectedGroup);
});

test('a later TLS 1.3 diagnostic conflicts with a complete TLS 1.2 ServerHello', () => {
    const message = 'Consuming ServerHello handshake message';
    const legacyBody = `"ServerHello": {
  "server version": "TLSv1.2",
  "cipher suite": "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384(0xC030)",
  "extensions": []
}`;
    const expanded = expandedPayload(message, legacyBody);
    const inlineFooter = expanded.replace(/\n  \]\n}$/, '\n  ] }');
    const diagnostic = log('Negotiated protocol version: TLSv1.3');
    for (const hello of [payload(message, legacyBody), expanded, expanded.replace(/\n}$/, '\n  }'), inlineFooter]) {
        assert.equal(one(client(), hello).tlsVersion, 'TLSv1.2');
        for (const input of [[client(), hello, diagnostic], [client(), diagnostic, hello]]) {
            const result = parsed(...input);
            const [{ negotiation: n, tlsVersion }] = result.interactions;
            assert.equal(result.status, 'partial');
            assert.equal(n.protocol.selected.status, 'inconsistent');
            assert.deepEqual(new Set(n.protocol.selected.candidates), new Set(['TLSv1.2', 'TLSv1.3']));
            assert.equal(tlsVersion, null);
            assert.equal(n.protocol.legacyCompatibility, false);
            assert.doesNotMatch(copyTlsSecuritySummary(n, null, 'en'), /is a compatibility field/);
        }
    }
    assert.equal(one(client(), server(), diagnostic).negotiation.protocol.legacyCompatibility, true);
});

test('certificate and endpoint diagnostics require a scoped JSSE record body', () => {
    const close = 'SSLSocket duplex close failed: java.net.SocketException: Socket is closed';
    const rejection = 'java.security.cert.CertPathValidatorException: PKIX path validation failed';
    const hostFailure = 'java.security.cert.CertificateException: No name matching other.example found';
    const expandedClose = expandedPayload(close);
    for (const end of [log(close, '30', 'SSLSocketImpl.java'),
        payload(close, '  java.net.SocketException: Socket is closed', '30', 'SSLSocketImpl.java'),
        expandedClose, expandedClose.replace(/\n}$/, '\n  }')]) {
        const i = one(client(), server(), complete, end, rejection, hostFailure);
        const n = i.negotiation;
        assert.equal(n.handshake.status, 'completed');
        missing(n.validation.trust);
        missing(n.validation.hostname);
        assert.ok(i.rawLines.includes(rejection) && i.rawLines.includes(hostFailure));
        const events = tlsObservedSequence(i);
        assert.ok(events.some(event => event.kind === 'transport'));
        assert.ok(events.every(event => event.kind !== 'failure'));
        const olderRecords = i.observedRecords.map(({ bodyEnd, ...record }) => record);
        assert.deepEqual(tlsObservedSequence({ ...i, observedRecords: olderRecords }), events);
        assert.doesNotMatch(copyTlsSecuritySummary(n, null, 'en'), /Rejected in the log/);
    }
    const fatal = 'Fatal (CERTIFICATE_UNKNOWN): server validation failed';
    for (const block of [payload(fatal, `  ${rejection}`),
        expandedPayload(fatal, `"throwable": {\n  java.lang.Exception: details with an unmatched ]\n  ${rejection}\n}`)]) {
        const source = [client(), server(), block, hostFailure].join('\n');
        const n = one(source).negotiation;
        assert.equal(n.handshake.status, 'failed');
        assert.equal(n.validation.trust.value, 'rejected');
        assert.equal(source.split('\n')[n.validation.trust.evidence[0].startLine - 1].trim(), rejection);
        missing(n.validation.hostname);
    }
});

test('same-name threads and reused threads never borrow selected groups, signatures or outcomes', () => {
    const cert = tid => payload('Consuming CertificateVerify handshake message',
        '"CertificateVerify": { "signature algorithm": rsa_pss_rsae_sha256 }', tid);
    const text = [client(), client({ tid: '31' }), server(), server({ tid: '31', group: 'x25519' }), cert('30'),
        log('Fatal (CERTIFICATE_UNKNOWN): PKIX path building failed', '31'), complete];
    const result = parsed(...text);
    const [hybrid, classic] = result.interactions;
    assert.equal(hybrid.negotiation.authentication.server.signature.value.scheme, 'rsa_pss_rsae_sha256');
    missing(classic.negotiation.authentication.server.signature);
    assert.equal(hybrid.outcome, 'success');
    assert.equal(classic.outcome, 'failure');
    assert.equal(classic.negotiation.keyExchange.value, 'classical');
    const joined = text.join('\n').split('\n');
    assert.match(joined[classic.negotiation.selectedGroup.evidence[0].startLine - 1], /x25519/);
    const reused = parsed(client(), server(), client(), server({ group: 'x25519' }), complete);
    assert.ok(reused.interactions.every(i => i.negotiation.handshake.status === 'ambiguous' && !i.negotiation.selectedGroup?.value));
});

test('explicit-only records are retained while conflicting or missing identities withhold connection facts', () => {
    const versionOnly = one(log('Negotiated protocol version: TLSv1.3')).negotiation;
    assert.equal(versionOnly.protocol.selected.value, 'TLSv1.3');
    assert.equal(versionOnly.handshake.status, 'incomplete');
    const earlyOnly = one(log('Received early data (1 bytes)')).negotiation;
    assert.equal(earlyOnly.earlyData.payload.value, 'observed');
    missing(earlyOnly.selectedGroup);
    for (const input of [[client({ tid: '' }), server({ tid: '' }), log('Handshake completed', '')],
        [client(), log('connection id: a'), server(), log('connection id: b'), complete]]) {
        const report = parsed(...input);
        assert.equal(report.status, 'partial');
        assert.ok(report.interactions.length > 0);
        assert.ok(report.interactions.every(i => i.negotiation.handshake.status === 'ambiguous' && !i.negotiation.selectedGroup));
    }
});

test('ignored extensions have their physical source, while validation and peer/SNI stay independent', () => {
    const n = one(client(), log('server_name: requested.example'), log('peer address: [::1]:443'),
        server(), log('Ignore impact of unsupported extension: key_share'),
        log('Fatal (CERTIFICATE_UNKNOWN): No name matching requested.example found')).negotiation;
    assert.equal(n.scope.sni.value, 'requested.example');
    assert.equal(n.scope.remoteAddress.value, '[::1]:443');
    assert.equal(n.ignoredExtensions[0].extension, 'key_share');
    assert.equal(n.ignoredExtensions[0].phase, 'server-hello');
    assert.equal(n.keyExchange.value, 'hybrid');
    assert.equal(n.validation.hostname.value, 'rejected');
    missing(n.validation.trust);
});

test('TLS 1.2, mTLS and old analysis objects preserve the scope of each fact', () => {
    const legacy = one(capture('jdk25-tlsv1.2-success-client')).negotiation;
    assert.equal(legacy.protocol.selected.value, 'TLSv1.2');
    assert.equal(legacy.protocol.legacyCompatibility, false);
    assert.equal(legacy.cipherSuite.value.keyScheduleHash, null);
    assert.equal(legacy.authentication.server.signature.value.message, 'ServerKeyExchange');
    assert.equal(legacy.validation.trust.value, 'anchor-observed');
    missing(legacy.validation.hostname);
    const mutual = one(capture('jdk27-tlsv1.3-mutual-server')).negotiation;
    assert.equal(mutual.authentication.client.signature.value.scheme, 'rsa_pss_rsae_sha256');
    assert.ok(mutual.authentication.client.certificate.value.certificates.length);
    const old = tlsSecurityPresentation(undefined, null, 'sv');
    assert.ok(old.overview.every(row => /saknas/i.test(row.value)));
});

test('only explicit source metadata supplies runtime, config and available primitives', () => {
    const prologue = [
        '# JvmScope TLS metadata: diagnostic report',
        'java.runtime.version=25.0.5+9',
        'java.vendor=Oracle Corporation',
        'java.vendor.version=Oracle JDK',
        'tls.provider=SunJSSE 25',
        'crypto.primitives=ML-KEM, ML-DSA',
        'system jdk.tls.namedGroups=x25519',
        'security jdk.tls.disabledAlgorithms=SSLv3, RC4',
        '-Djdk.tls.disabledAlgorithms=misplaced-value',
        'SSLParameters.getNamedGroups()=null',
    ];
    const diagnostics = parsed(...prologue);
    assert.equal(diagnostics.status, 'partial');
    assert.equal(diagnostics.interactions.length, 0);
    const { runtime, interactions: [interaction] } = parsed(...prologue, client(), server({ group: 'x25519' }));
    assert.equal(runtime.version.value, '25.0.5+9');
    assert.equal(runtime.version.evidence[0].origin, 'diagnostic-report');
    assert.equal(runtime.version.evidence[0].startLine, 2);
    assert.equal(runtime.build.value, '9');
    assert.deepEqual(runtime.primitives.value, ['ML-KEM', 'ML-DSA']);
    assert.equal(runtime.namedGroups.value.source, 'provider-default');
    assert.deepEqual(runtime.configuration.map(item => item.propertyType), ['system-property', 'security-property', 'system-property']);
    assert.equal(interaction.negotiation.keyExchange.value, 'classical');
    missing(parsed('Java 25', log('Produced ClientHello handshake message')).runtime.version);
    assert.equal(parsed(...prologue, 'java.runtime.version=27+35', client()).runtime.version.status, 'inconsistent');
});
