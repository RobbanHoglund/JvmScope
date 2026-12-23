/** Windows PowerShell 5.1 writes `jstack … > dump.txt` as UTF-16 with a byte-order mark. */
export function decodeCaptureText(buffer, options) {
    const bytes = new Uint8Array(buffer);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding, options).decode(bytes);
}

export async function readCaptureText(file) {
    const text = await file.text();
    // Chromium and WebKit honor the byte-order mark in File.text(). Firefox decodes
    // only UTF-8, so each of the two mark bytes becomes a replacement character.
    return text.startsWith('\uFFFD\uFFFD') ? decodeCaptureText(await file.arrayBuffer()) : text;
}
