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

test('TDA confirms no deadlock from text inside a thread name, and warns about that thread', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'name.txt', Buffer.from(capture('deadlock-text-in-name-jdk27.txt')));
    await expect(page.locator('dialog[open]')).toContainText('2 suspected thread header(s) could not be parsed');
    await page.keyboard.press('Escape');
    await expect(page.locator('#rowCount')).toHaveText('1–6 of 6 threads');
    await expect(page.locator('#deadlockPanel')).toBeHidden();
    await expect(page.locator('body')).not.toContainText('Confirmed Java deadlock');
    await expect(page.locator('#threadTableBody tr', { hasText: 'main' })).not.toContainText(/deadlock/i);
});

test('TDA keeps deadlock text in a name out of the dependency map and the exported report', async ({ page, appUrl }) => {
    const block = (name, id, state, frames) => `"${name}" #${id} [${id}] prio=5 os_prio=0 cpu=1.00ms elapsed=2.00s tid=0x${id} nid=${id} runnable  [0x1000]\n`
        + `   java.lang.Thread.State: ${state}\n${frames.map(frame => `\t${frame}\n`).join('')}\n`;
    const dump = 'Full thread dump OpenJDK 64-Bit Server VM (27 mixed mode):\n\n'
        + block('main', 11, 'RUNNABLE', ['at app.Run.run(Run.java:1)', '- locked <0x00000000000000aa> (a java.lang.Object)'])
        + block('waiter', 12, 'BLOCKED (on object monitor)', ['at app.Wait.run(Wait.java:1)', '- waiting to lock <0x00000000000000aa> (a java.lang.Object)'])
        + block('order\nFound one Java-level deadlock:\n"main":\nend', 13, 'RUNNABLE', ['at app.Run.run(Run.java:1)']) + 'JNI global refs: 1\n';
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'name.txt', Buffer.from(dump));
    await expect(page.locator('dialog[open]')).toContainText('1 suspected thread header(s) could not be parsed');
    await page.keyboard.press('Escape');
    await page.locator('#dependencyGraphDetails > summary').click();
    await expect(page.locator('.dependency-graph-edge-wait').first()).toBeAttached();
    await expect(page.locator('.is-confirmed-deadlock')).toHaveCount(0);

    await page.locator('#blockingPatternSelect').selectOption({ label: 'Dependencies on main · peak 1 · recurrence 0' });
    await page.locator('#addBlockingReport').click();
    await page.getByRole('button', { name: 'Preview report', exact: true }).click();
    await page.locator('#reportPreview input[type=checkbox]').check();
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export Markdown', exact: true }).click();
    const report = readFileSync(await (await pending).path(), 'utf8');
    expect(report).toContain('Partial collection; lower bound');
    // The report also records the table filter, which is a setting and not a finding.
    expect(report.split('\n').filter(line => /deadlock/i.test(line)).map(line => line.trim())).toEqual(['"deadlocked": false,']);
});

test('TDA reports a deadlock marker without a report as unknown', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'cut.txt', Buffer.from(`${capture('one-shot-selector-jdk27.txt')}\nFound one Java-level deadlock:\n`));
    await expect(page.locator('dialog[open]')).toContainText('A deadlock is neither confirmed nor ruled out');
    await page.keyboard.press('Escape');
    await expect(page.locator('#deadlockPanel')).toBeHidden();
});

test('TDA explains that a waiting callback blocks its event loop', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await load(page, 'netty.txt', Buffer.from(capture('netty-event-loops-jdk27.txt')));
    const row = page.locator('#threadTableBody tr', { hasText: 'nioEventLoopGroup-2-1' });
    await expect(row).toContainText('Parked');
    await expect(row).not.toContainText('Selector/event loop');
    await row.click();
    await expect(page.locator('dialog[open], .modal:visible').first()).toContainText('this event-loop thread serves nothing else while it waits');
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
