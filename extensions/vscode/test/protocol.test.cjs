const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_BYTES, validateRequest, readSources } = require('../src/protocol.cjs');
const { CaptureDropController } = require('../src/capture-drop.cjs');
const uri = name => ({ path: '/' + name, toString: () => 'testfs:/' + name });
const request = (action, fields = {}) => ({ channel: 'jvmscope', version: 1, type: 'request', id: 'web:1', action, ...fields });

test('knowledge navigation accepts the full encoded search field while remaining bounded', () => {
    const route = '/knowledge/thread-dumps.html?java=21#find=' + encodeURIComponent('界'.repeat(512)) + '&section=check';
    assert.equal(validateRequest(request('navigate', { route })).route, route);
    assert.throws(() => validateRequest(request('navigate', { route: '/' + 'a'.repeat(8192) })), /Invalid page/);
});

test('native requests reject command execution, paths and executable exports', () => {
    for (const message of [request('executeCommand'), request('save', { name: '../secret.txt', base64: 'YQ==' }),
        request('save', { name: 'launch.js', base64: 'YQ==' }), request('external', { url: 'command:workbench.action.terminal.new' }),
        request('external', { url: 'file:///private/capture.log' }), { ...request('paste'), channel: 'other' },
        { ...request('paste'), version: 2 }, request('save', { name: 'report.html', base64: '@@@=' })]) {
        assert.throws(() => validateRequest(message));
    }
    assert.equal(validateRequest(request('save', { name: 'jvmscope-findings.md', base64: 'YQ==' })).action, 'save');
    assert.equal(validateRequest(request('external', { url: 'https://docs.oracle.com/en/java/' })).action, 'external');
});

test('selected dirty and untitled editors use their in-memory text, never stale disk data', async () => {
    const capture = uri('unsaved.txt'); let reads = 0;
    const vscode = { FileType: { Directory: 2 }, workspace: { textDocuments: [{ uri: capture, getText: () => 'current buffer ✓' }],
        fs: { stat: async () => { reads++; throw new Error('Must not read disk'); } } } };
    assert.deepEqual(await readSources(vscode, [capture], 'tda'), [{ name: 'unsaved.txt', text: 'current buffer ✓' }]);
    assert.equal(reads, 0);
});

test('virtual filesystem inputs preserve selection order and reject binary or oversized sources', async () => {
    const values = { 'a.txt': 'first', 'b.txt': 'second' }; let reads = 0;
    const vscode = { FileType: { Directory: 2 }, workspace: { textDocuments: [], fs: {
        stat: async () => ({ type: 1, size: 6 }),
        readFile: async value => { reads++; return Buffer.from(values[value.path.slice(1)]); },
    } } };
    assert.deepEqual((await readSources(vscode, [uri('b.txt'), uri('a.txt')], 'tda')).map(source => source.text), ['second', 'first']);
    await assert.rejects(readSources(vscode, [uri('a.txt'), uri('b.txt')], 'tls'), /one TLS log/);
    vscode.workspace.fs.stat = async () => ({ type: 1, size: MAX_BYTES + 1 });
    await assert.rejects(readSources(vscode, [uri('a.txt')], 'tda'), /64 MiB/); assert.equal(reads, 2);
    vscode.workspace.fs.stat = async () => ({ type: 2, size: 0 });
    await assert.rejects(readSources(vscode, [uri('a.txt')], 'tda'), /not folders/);
    vscode.workspace.fs.stat = async () => ({ type: 1, size: 2 });
    vscode.workspace.fs.readFile = async () => Uint8Array.from([0xc3, 0x28]);
    await assert.rejects(readSources(vscode, [uri('binary.txt')], 'tda'), /encoded data|encoding/);
});

test('UTF-16 captures from Windows PowerShell 5.1 are decoded, and other encodings name the file', async () => {
    const bytes = Buffer.from('\uFEFFFull thread dump ✓\r\n', 'utf16le');
    const read = value => readSources({ FileType: { Directory: 2 }, workspace: { textDocuments: [], fs: {
        stat: async () => ({ type: 1, size: value.length }), readFile: async () => Uint8Array.from(value) } } }, [uri('dump.txt')], 'tda');
    for (const value of [bytes, Buffer.from(bytes).swap16()]) assert.equal((await read(value))[0].text, 'Full thread dump ✓\r\n');
    await assert.rejects(read(Buffer.from([0x81, 0x40])), /^Error: dump\.txt has an unsupported text encoding\. Save it as UTF-8 and try again\.$/);
});

test('one import limit gives the same answer for chosen and dropped files, in any order and encoding', async () => {
    const MiB = 1024 ** 2;
    const utf16 = (size, character = 'a', bigEndian = false) => {
        const bytes = Buffer.alloc(size, Buffer.from(character, 'utf16le')); bytes.writeUInt16LE(0xfeff);
        return bigEndian ? bytes.swap16() : bytes;
    };
    const chosen = async files => {
        const registered = [];
        const vscode = { FileType: { Directory: 2 }, workspace: { textDocuments: [], fs: {
            stat: async value => ({ type: 1, size: files[+value.path.slice(1)].length }), readFile: async value => files[+value.path.slice(1)] } } };
        try { return (await readSources(vscode, files.map((_, index) => uri(String(index))), 'tda', value => { registered.push(value); return 'id'; })).length; }
        catch (error) { assert.deepEqual(registered, [], 'a rejected import registers no source'); return error.message; }
    };
    const dropped = async files => {
        let result;
        const drop = new CaptureDropController({ window: { showErrorMessage: message => { result = message; } } }, async (_, { sources }) => { result = sources.length; });
        await drop.handleDrop({ analyzer: 'tda' }, files.map((data, index) => ({ asFile: () => ({ name: String(index), data: async () => data }) })), { isCancellationRequested: false });
        return result;
    };
    const stored = 'Selected captures exceed the 64 MiB import limit.', text = 'Selected captures exceed the 64 MiB import limit as UTF-8 text.';
    const small = Buffer.from('small'), half = utf16(40 * MiB);
    for (const [name, files, expected] of [
        ['UTF-8 at the limit', [Buffer.alloc(64 * MiB, 'a')], 1],
        ['UTF-8 above it', [Buffer.alloc(64 * MiB + 1, 'a')], stored],
        ['UTF-16 at the limit', [utf16(64 * MiB)], 1],
        ['UTF-16 above it', [utf16(64 * MiB + 2)], stored],
        ['two files that only fit as UTF-8', [half, half], stored],
        ['a file that only fits as UTF-16', [utf16(44 * MiB, '\u6f22')], text],
        ['the same, big-endian', [utf16(44 * MiB, '\u6f22', true)], text],
        ['mixed encodings', [half, Buffer.alloc(24 * MiB, 'a'), small], stored],
        ['mixed encodings, reversed', [small, Buffer.alloc(24 * MiB, 'a'), half], stored],
        ['mixed encodings that fit', [half, Buffer.alloc(24 * MiB - 5, 'a'), small], 3],
    ]) {
        assert.equal(await chosen(files), expected, `chosen: ${name}`);
        assert.equal(await dropped(files), expected, `dropped: ${name}`);
    }
});

test('an open document counts with its unsaved text', async () => {
    const open = uri('open.txt');
    const read = (text, size) => readSources({ FileType: { Directory: 2 }, workspace: { textDocuments: [{ uri: open, version: 3, getText: () => text }],
        fs: { stat: async () => ({ type: 1, size }), readFile: async () => Buffer.alloc(size, 'a') } } }, [open, uri('closed.txt')], 'tda');
    assert.equal((await read('a'.repeat(1024), MAX_BYTES - 1024)).length, 2);
    await assert.rejects(read('a'.repeat(1025), MAX_BYTES - 1024), /64 MiB/);
});

test('a file growing after stat is checked again, and input errors do not yield partial imports', async () => {
    let reads = 0;
    const vscode = { FileType: { Directory: 2 }, workspace: { textDocuments: [], fs: {
        stat: async () => ({ type: 1, size: 1 }), readFile: async () => { reads++; return { byteLength: MAX_BYTES + 1 }; },
    } } };
    await assert.rejects(readSources(vscode, [uri('growing.txt')], 'tda'), /64 MiB/); assert.equal(reads, 1);
    await assert.rejects(readSources(vscode, [], 'tda'), /between 1 and 50/);
});


test('AI cancellation requires a bounded job ID, never a provider command', () => {
    assert.equal(validateRequest(request('aiStatus')).action, 'aiStatus');
    assert.equal(validateRequest(request('cancelAi', { jobId: 'ai:12' })).jobId, 'ai:12');
    for (const jobId of [undefined, '', 'web:1', 'command:cancel', 'ai:' + '1'.repeat(13), {}]) {
        assert.throws(() => validateRequest(request('cancelAi', { jobId })), /Invalid AI job/);
    }
});
