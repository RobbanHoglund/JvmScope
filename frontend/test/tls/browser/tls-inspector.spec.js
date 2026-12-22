import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';

const runtime = name => fileURLToPath(new URL(`../fixtures/runtime/${name}.txt`, import.meta.url));
const review = name => fileURLToPath(new URL(`../fixtures/review/${name}.txt`, import.meta.url));
const security = page => page.locator('#tlsInspector .tls-security');
const investigate = async (page, file) => {
    await page.locator('#tlsInvestigateColumns').dispatchEvent('click');
    await page.locator('#fileInput').setInputFiles(file);
    await expect(page.locator('#tlsInspector')).toBeVisible();
};
const metadata = { name: 'metadata.log', mimeType: 'text/plain',
    buffer: Buffer.from('# JvmScope TLS metadata: diagnostic report\njava.runtime.version=25.0.5+9\ncrypto.primitives=ML-KEM') };

test('TLS real reset and HelloRetryRequest captures show completed handshakes', async ({ page }) => {
    await investigate(page, review('jdk27-tlsv1.3-reset-after-completion'));
    await expect(page.locator('#tlsTableBody .status-badge')).toHaveText(['success', 'success']);
    await page.getByRole('button', { name: 'Select interaction 1', exact: true }).click();
    await expect(page.locator('#tlsInspector .tls-event-failure')).toHaveCount(0);
    await expect(page.locator('#tlsInspector .tls-event-transport').first()).toContainText('after completion');
    await expect(page.locator('#tlsInspector .tls-sequence-note').first()).toContainText('UTC 2026-12-22.');
    await expect(page.locator('#tlsTableBody .tls-row-later')).toHaveText('Interrupted after completion');
    await expect(page.locator('#tlsInspector .tls-verdict')).toContainText('The connection was interrupted after the local handshake completed.');
    await page.getByRole('button', { name: 'Full details', exact: true }).click();
    await page.getByRole('button', { name: 'Copy summary', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('Outcome explanation: The connection was interrupted');
    await page.keyboard.press('Escape');
    await page.locator('#fileInput').setInputFiles(review('jdk27-tlsv1.3-hello-retry'));
    await expect(page.locator('#fileName')).toHaveText('jdk27-tlsv1.3-hello-retry.txt');
    await expect(page.locator('#tlsTableBody .status-badge')).toHaveText(['success', 'success']);
    await expect(page.locator('#tlsInspector .tls-event-title', { hasText: 'HelloRetryRequest' })).toHaveCount(1);
    await expect(page.locator('#tlsTableBody .tls-row-later')).toHaveCount(0);
});

test('TLS 1.2 without a named group explains it in the list and the overview', async ({ page }) => {
    await investigate(page, review('jdk27-tlsv1.2-static-rsa'));
    await expect(page.locator('.tls-row-security:visible').first()).toContainText('RSA key transport');
    await expect(security(page)).toContainText('without forward secrecy');
    await expect(security(page).locator('[data-security-fact="group"]').first()).not.toContainText('Not captured');
    await page.getByRole('tab', { name: 'Certificates' }).click();
    const certificate = page.locator('[data-certificate="server"]');
    await expect(certificate).toContainText('Valid: 2026-12-22 10:41:43.000 CET');
    await expect(certificate).toContainText('DNS: localhost, IP: 127.0.0.1');
});

test('TLS language choice keeps opened evidence and is remembered', async ({ page }) => {
    await investigate(page, runtime('jdk27-tlsv1.3-success-client'));
    await security(page).getByText('Offered and selected', { exact: true }).click();
    const expand = security(page).locator('[data-expand-evidence]:visible').first();
    await expand.click();
    await expect(expand).toHaveAttribute('aria-expanded', 'true');
    const language = page.locator('#tlsInspector [data-security-language]');
    await language.selectOption('sv');
    await expect(language).toBeFocused();
    await expect(security(page).locator('[data-expand-evidence][aria-expanded="true"]')).toHaveCount(1);
    await expect(security(page).getByText('Erbjudet och valt', { exact: true })).toBeVisible();
    await page.reload();
    await investigate(page, runtime('jdk27-tlsv1.3-success-client'));
    await expect(security(page).getByRole('heading', { name: 'Förhandlad säkerhet' })).toBeVisible();
});

test('TLS metadata without a handshake is a neutral state with its own language choice', async ({ page }) => {
    await page.locator('#fileInput').setInputFiles(metadata);
    const panel = page.locator('#tlsRuntimeOnly');
    await expect(panel).toContainText('25.0.5+9');
    await expect(page.locator('#errorState')).toBeHidden();
    await expect(page.locator('#statsSummary')).toHaveText('Java metadata only. No TLS interactions captured.');
    await panel.locator('[data-security-language]').selectOption('sv');
    await expect(panel.locator('.tls-security')).toHaveAttribute('lang', 'sv');
    await expect(panel.locator('[data-security-language]')).toBeFocused();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.locator('#statsSummary')).toHaveText('No data loaded.');
    await expect(page.locator('#emptyState')).toContainText('Load a TLS log to begin');
    await page.locator('#fileInput').setInputFiles({ name: 'other.log', mimeType: 'text/plain', buffer: Buffer.from('not a TLS log') });
    await expect(page.locator('#statsSummary')).toContainText('Is this a JSSE debug log');
});

test('TLS file input is released so the same growing log can be chosen again', async ({ page }) => {
    for (const lines of [1, 2]) {
        const text = Array.from({ length: lines }, (_, index) =>
            `javax.net.ssl|DEBUG|${30 + index}|w|2026-12-09 12:00:00.001 UTC|X.java:1|Produced ClientHello handshake message`).join('\n');
        await page.locator('#fileInput').setInputFiles({ name: 'growing.log', mimeType: 'text/plain', buffer: Buffer.from(text) });
        await expect(page.locator('#tlsTableBody tr')).toHaveCount(lines);
        expect(await page.locator('#fileInput').evaluate(input => input.value)).toBe('');
    }
});

test('TLS filter menus and the diagnosis stay reachable in narrow editor panes', async ({ page }) => {
    await investigate(page, runtime('jdk27-tlsv1.3-untrusted-client'));
    await page.locator('#tlsAnalysis').evaluate(panel => { panel.open = true; });
    for (const width of [1100, 900, 768, 480, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        for (const menu of ['#tlsPeriodMenu', '#tlsFailureFacet', '#tlsHostFacet', '#tlsSniFacet']) {
            await page.locator(menu).evaluate(item => { item.open = true; });
            const popover = page.locator(`${menu} > div`);
            await expect(popover).toBeVisible();
            const { left, right } = await popover.evaluate(item => item.getBoundingClientRect().toJSON());
            expect(left, `${menu} left at ${width}`).toBeGreaterThanOrEqual(0);
            expect(right, `${menu} right at ${width}`).toBeLessThanOrEqual(width);
            await page.locator(menu).evaluate(item => { item.open = false; });
        }
        const diagnosis = page.locator('.tls-row-diagnosis, #tlsTableBody td:last-child').first();
        expect((await diagnosis.boundingBox()).width, `diagnosis at ${width}`).toBeGreaterThan(110);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `page overflow at ${width}`).toBeLessThanOrEqual(1);
    }
    // The start and end remain on the timeline. Fonts are wider on other platforms, so text needs spare room.
    await expect(page.locator('#tlsTimelineAxis span:visible')).toHaveCount(2);
    await page.addStyleTag({ content: '* { letter-spacing: 1.5px !important; }' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'page overflow with wide text').toBeLessThanOrEqual(1);
});

test('TLS language choice keeps the opened source line of a metadata-only capture', async ({ page }) => {
    await page.locator('#fileInput').setInputFiles(metadata);
    const runtimeOnly = page.locator('#tlsRuntimeOnly');
    const configuration = runtimeOnly.locator('[data-security-disclosure]').first();
    const preview = runtimeOnly.locator('.tls-security-preview');
    const language = runtimeOnly.locator('[data-security-language]');
    await configuration.locator('summary').first().click();
    // Nothing was opened yet, so nothing may appear.
    await language.selectOption('sv');
    await expect(preview).toBeHidden();
    await language.selectOption('en');
    await runtimeOnly.getByRole('button', { name: /Show evidence.*Reported runtime version/ }).click();
    await expect(preview).toHaveText('L2 · java.runtime.version=25.0.5+9');
    for (const value of ['sv', 'en']) {
        await language.selectOption(value);
        await expect(preview).toBeVisible();
        await expect(preview).toHaveText('L2 · java.runtime.version=25.0.5+9');
        await expect(configuration).toHaveAttribute('open', '');
        await expect(language).toBeFocused();
    }
    // Another file starts without the old line.
    await page.locator('#fileInput').setInputFiles({ ...metadata, name: 'other.log' });
    await expect(page.locator('#fileName')).toHaveText('other.log');
    await expect(preview).toBeHidden();
});
