const { validateFindingContext } = require('./ai-finding-context.cjs');
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 50;
const { validateAiInput } = require('./ai-analysis.cjs');
const actions = new Set(['chooseFiles', 'readDroppedFiles', 'copy', 'paste', 'openRaw', 'clearRaw', 'save', 'navigate', 'external', 'syncSources', 'openSource', 'aiProviders', 'analyzeAi', 'aiStatus', 'cancelAi']);
function validateDroppedUris(uris) {
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_FILES) throw new Error('Choose between 1 and 50 capture files.');
    for (const uri of uris) {
        if (typeof uri !== 'string' || uri.length > 8192 || /[\x00-\x20\x7f]/.test(uri)
            || !/^(?:file:\/\/[^/]*\/|vscode-remote:\/\/[^/]+\/|untitled:)[^?#]+(?:#[^?]*)?$/.test(uri)) {
            throw new Error('Drop local files, remote workspace files or untitled editors. Web links and commands are not capture files.');
        }
        try { decodeURIComponent(uri); } catch { throw new Error('Invalid dropped file URI.'); }
    }
    return uris;
}
function parseDroppedUris(vscode, uris) {
    validateDroppedUris(uris);
    // An editor selection may add #L3,5. Read the file, not a different resource.
    return [...new Map(uris.map(value => {
        const uri = vscode.Uri.parse(value, true).with({ fragment: '' });
        return [uri.toString(), uri];
    })).values()];
}
const sourceId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const text = value => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_BYTES;
function isMessage(message) {
    return message && message.channel === 'jvmscope' && message.version === 1 && typeof message.type === 'string';
}
function validateRequest(message) {
    if (!isMessage(message) || message.type !== 'request' || typeof message.id !== 'string'
        || !/^web:\d{1,12}$/.test(message.id) || !actions.has(message.action)) throw new Error('Unsupported extension request.');
    if (['copy', 'openRaw'].includes(message.action) && !text(message.text)) throw new Error('Text exceeds the 64 MiB limit.');
    if (message.action === 'readDroppedFiles') validateDroppedUris(message.uris);
    if (message.action === 'openRaw' && (typeof message.name !== 'string' || message.name.length > 240)) throw new Error('Invalid evidence name.');
    if (message.action === 'cancelAi' && (typeof message.jobId !== 'string' || !/^ai:\d{1,12}$/.test(message.jobId))) throw new Error('Invalid AI job.');
    if (message.action === 'analyzeAi') { validateAiInput(message.provider, message.prompt); validateFindingContext(message.findingContext); }
    if (message.action === 'save') {
        if (typeof message.name !== 'string' || !/^[\w.-]{1,180}\.(?:md|html|txt|json|png)$/.test(message.name)
            || typeof message.base64 !== 'string' || message.base64.length > Math.ceil(MAX_BYTES / 3) * 4
            || message.base64.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message.base64)) throw new Error('Invalid export.');
    }
    // Knowledge search permits 512 characters; percent-encoded Unicode and the
    // page/version/section suffix can exceed the old 500-character route bound.
    if (message.action === 'navigate' && (typeof message.route !== 'string' || message.route.length > 8192)) throw new Error('Invalid page.');
    if (message.action === 'syncSources' && (!Array.isArray(message.sourceIds) || message.sourceIds.length > 1000
        || !message.sourceIds.every(sourceId))) throw new Error('Invalid source references.');
    if (message.action === 'openSource' && (!sourceId(message.sourceId) || !Number.isSafeInteger(message.startLine)
        || !Number.isSafeInteger(message.endLine) || message.startLine < 1 || message.endLine < message.startLine)) throw new Error('Invalid source location.');
    if (message.action === 'external') {
        if (typeof message.url !== 'string' || message.url.length > 4096) throw new Error('Invalid external link.');
        const url = new URL(message.url);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP(S) documentation links can be opened.');
    }
    return message;
}
function sourceName(uri) { return uri.path.split('/').pop() || 'capture.txt'; }
// Windows PowerShell 5.1 writes redirected output as UTF-16 with a byte-order mark.
function decodeCapture(name, bytes) {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw new Error(`${name} has an unsupported text encoding. Save it as UTF-8 and try again.`); }
}
// One limit for every way in. UTF-16 can be larger on disk than as UTF-8 text, or
// smaller, so stored bytes and text are counted apart and neither may pass it.
class ImportBudget {
    constructor() { this.stored = 0; this.text = 0; }
    checkStored(size) {
        if (this.stored + size > MAX_BYTES) throw new Error('Selected captures exceed the 64 MiB import limit.');
    }
    /** Omit the stored size for an open document, whose text may be unsaved. */
    add(content, storedSize = null) {
        const size = Buffer.byteLength(content, 'utf8');
        this.checkStored(storedSize ?? size);
        this.stored += storedSize ?? size;
        this.text += size;
        if (this.text > MAX_BYTES) throw new Error('Selected captures exceed the 64 MiB import limit as UTF-8 text.');
    }
}
async function readSources(vscode, uris, analyzer, registerSource = null) {
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_FILES) throw new Error('Choose between 1 and 50 capture files.');
    if (analyzer === 'tls' && uris.length !== 1) throw new Error('Choose one TLS log at a time. Thread analysis supports multiple files.');
    if (analyzer === 'gc' && uris.length !== 1) throw new Error('Choose one GC log at a time. JVM segments inside a file are analyzed separately.');
    const read = [], budget = new ImportBudget();
    for (const uri of uris) {
        const document = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
        let content;
        if (document) {
            content = document.getText();
            budget.add(content);
        } else {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.type & vscode.FileType.Directory) throw new Error('Choose capture files, not folders.');
            budget.checkStored(stat.size);
            const bytes = await vscode.workspace.fs.readFile(uri);
            budget.checkStored(bytes.byteLength);
            content = decodeCapture(sourceName(uri), bytes);
            budget.add(content, bytes.byteLength);
        }
        read.push({ uri, content, version: document?.version });
    }
    // Register only a complete import, so a rejected one leaves nothing behind.
    return read.map(({ uri, content, version }) => ({ name: sourceName(uri), text: content,
        ...(registerSource ? { hostSourceId: registerSource(uri, content, version) } : {}) }));
}
module.exports = { MAX_BYTES, MAX_FILES, isMessage, validateRequest, decodeCapture, ImportBudget, readSources, validateDroppedUris, parseDroppedUris };
