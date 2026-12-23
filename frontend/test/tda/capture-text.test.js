import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeCaptureText, readCaptureText } from '../../assets/javautils/capture-text.js';
import { analyzeThreadDump } from '../../assets/javautils/tda/parser.js';

const text = 'Full thread dump OpenJDK 64-Bit Server VM (27):\r\n\r\n"arbetare-å✓" #1 [1] prio=5 os_prio=0 cpu=1.00ms elapsed=1.00s tid=0x1 nid=1 runnable  [0x1]\r\n   java.lang.Thread.State: RUNNABLE\r\n\tat a.B.c(B.java:1)\r\n';
const littleEndian = Buffer.from(`\uFEFF${text}`, 'utf16le');
const bigEndian = Buffer.from(littleEndian).swap16();
const file = (bytes, decode) => ({ text: async () => decode(bytes), arrayBuffer: async () => Uint8Array.from(bytes).buffer });
const utf8Only = bytes => new TextDecoder().decode(bytes);

test('UTF-16 captures from Windows PowerShell 5.1 are read in browsers with and without mark detection', async () => {
    for (const bytes of [littleEndian, bigEndian]) {
        for (const decode of [utf8Only, value => decodeCaptureText(value)]) {
            const value = await readCaptureText(file(bytes, decode));
            assert.equal(value, text);
            assert.deepEqual(analyzeThreadDump(value).snapshots[0].parsedThreads.map(thread => thread.threadName), ['arbetare-å✓']);
        }
    }
});

test('UTF-8 captures are read once, unchanged, with or without a mark', async () => {
    const reads = [];
    const plain = { text: async () => { reads.push('text'); return text; }, arrayBuffer: async () => { reads.push('bytes'); } };
    assert.equal(await readCaptureText(plain), text);
    assert.deepEqual(reads, ['text']);
    assert.equal(decodeCaptureText(Buffer.from(`\uFEFF${text}`)), text);
    assert.equal(await readCaptureText(file(Buffer.alloc(0), utf8Only)), '');
});

test('strict decoding still rejects binary data', () => {
    assert.throws(() => decodeCaptureText(Uint8Array.of(0xc3, 0x28), { fatal: true }), TypeError);
});
