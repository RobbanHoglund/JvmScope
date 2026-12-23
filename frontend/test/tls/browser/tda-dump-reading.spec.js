import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures.js';

const capture = name => readFileSync(new URL(`../../tda/fixtures/dump-reading/${name}`, import.meta.url), 'utf8');
const load = (page, name, buffer) => page.locator('#fileInput').setInputFiles({ name, mimeType: 'text/plain', buffer });

test('TDA shows a deadlock through JNI instead of an all-clear', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'jni.txt', Buffer.from(capture('jni-deadlock-jdk27.txt')));
    const panel = page.locator('#deadlockPanel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Java Deadlock Detected');
    await expect(panel).toContainText('Cycle 1 · 2 reported participants');
    await expect(page.locator('#smartAnalysisPanel')).toContainText('Confirmed Java deadlock');
    await expect(page.locator('#smartAnalysisPanel')).not.toContainText('No configured material findings');
});

test('TDA warns about an unreadable thread name and keeps its state away from the previous thread', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'name.txt', Buffer.from(capture('line-break-name-jdk27.txt')));
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toContainText('1 suspected thread header(s) could not be parsed');
    await page.keyboard.press('Escape');
    const row = page.locator('#threadTableBody tr', { hasText: 'before' });
    await expect(row).toContainText('WAITING');
    await expect(row).not.toContainText('RUNNABLE');
});

test('TDA explains that a waiting callback blocks its event loop', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'netty.txt', Buffer.from(capture('netty-event-loops-jdk27.txt')));
    const row = page.locator('#threadTableBody tr', { hasText: 'nioEventLoopGroup-2-1' });
    await expect(row).toContainText('Parked');
    await expect(row).not.toContainText('Selector/event loop');
    await row.click();
    await expect(page.locator('dialog[open], .modal:visible').first()).toContainText('runs an event loop, which serves nothing else while it waits');
});

// Firefox decodes only UTF-8 in File.text(); Chromium honors the byte-order mark.
test('TDA and TLS open UTF-16 files from Windows PowerShell 5.1 in a UTF-8-only browser', async ({ page, appUrl }) => {
    await page.addInitScript(() => {
        File.prototype.text = async function () { return new TextDecoder().decode(await this.arrayBuffer()); };
    });
    const utf16 = text => Buffer.from(`\uFEFF${text}`, 'utf16le');
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'dump.txt', utf16(capture('netty-event-loops-jdk27.txt')));
    await expect(page.locator('#rowCount')).toHaveText('1–4 of 4 threads');

    const log = 'javax.net.ssl|ERROR|01|main|2026-09-01 10:00:00.000 GMT|TransportContext.java:1|Fatal (HANDSHAKE_FAILURE): utf16-marker';
    await page.goto(`${appUrl}/jvmscope/tls.html`);
    await load(page, 'tls.log', utf16(log));
    await expect(page.locator('body')).toContainText('utf16-marker');
});
