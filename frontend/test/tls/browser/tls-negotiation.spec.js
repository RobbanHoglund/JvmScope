import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';

const file = name => fileURLToPath(new URL(`../fixtures/runtime/${name}.txt`, import.meta.url));
const reviewDir = new URL('../../../../.run/tls-negotiation-review/', import.meta.url);
const security = page => page.locator('#tlsInspector .tls-security');
const fact = (page, key) => security(page).locator(`[data-security-fact="${key}"]`).first();

for (const [name, fixture, group, outcome] of [
    ['classical', 'jdk25-tlsv1.3-success-client', 'x25519', 'Completed locally'],
    ['hybrid', 'jdk27-tlsv1.3-success-client', 'X25519MLKEM768', 'Completed locally'],
    ['hybrid-failed', 'jdk27-tlsv1.3-untrusted-client', 'X25519MLKEM768', 'Handshake failed'],
]) {
    test(`TLS security shows the negotiated values in a real ${name} capture`, async ({ page }, info) => {
        await page.locator('#tlsInvestigateColumns').dispatchEvent('click');
        await page.locator('#tlsAnalysis').evaluate(panel => { panel.open = false; });
        await page.locator('#fileInput').setInputFiles(file(fixture));
        await expect(fact(page, 'version')).toContainText('TLS 1.3');
        await expect(fact(page, 'suite')).toContainText('TLS_AES_256_GCM_SHA384');
        await expect(fact(page, 'group')).toContainText(group);
        await expect(fact(page, 'handshake')).toContainText(outcome);
        await expect(fact(page, 'remote')).toContainText('Not captured');
        await expect(fact(page, 'sni')).toContainText('localhost');
        await expect(security(page)).toContainText('TLSv1.2 in ServerHello is a compatibility field');
        await expect(page.locator('.tls-row-security:visible')).toContainText(group);
        if (name === 'hybrid') {
            await expect(fact(page, 'pqComponent')).toContainText('ML-KEM-768');
            await expect(fact(page, 'serverSig')).toContainText('RSA-PSS / rsa_pss_rsae_sha256');
            await expect(security(page)).toContainText('Classical alternatives were offered.');
        }
        if (name === 'hybrid-failed') {
            await expect(security(page)).toContainText('A later handshake error prevented completion.');
            await security(page).getByText('Authentication and validation', { exact: true }).click();
            await expect(fact(page, 'trust')).toContainText('Rejected in the log');
        }
        if (process.env.JVMSCOPE_TLS_REVIEW_SCREENSHOTS === '1' && info.project.name === 'desktop') {
            await page.setViewportSize({ width: 1500, height: 1900 });
            await page.locator('#tlsSequencePanel').evaluate(panel => { panel.scrollTop = 0; });
            await expect.poll(() => security(page).evaluate(el =>
                el.getBoundingClientRect().bottom <= el.parentElement.getBoundingClientRect().bottom)).toBe(true);
            await security(page).screenshot({ path: fileURLToPath(new URL(`${name}.png`, reviewDir)) });
        }
        const evidence = fact(page, 'group').getByRole('button', { name: /Show evidence/ }).first();
        await evidence.focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('#tlsRawTab')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('.tls-source-row.is-evidence')).toBeFocused();
        await expect(page.locator('.tls-source-row.is-evidence')).toContainText(group);
        await expect(page.locator('#tlsEvidenceLocation')).toContainText(`${fixture}.txt`);
        await expect(page.locator('#tlsEvidencePreview')).toBeVisible();
    });
}

test('TLS security stays readable in a narrow panel and switches to Swedish by keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 440, height: 800 });
    await page.locator('#tlsInvestigateColumns').dispatchEvent('click');
    await page.locator('#fileInput').setInputFiles(file('jdk27-tlsv1.3-success-client'));
    await expect(security(page).getByRole('heading', { name: 'Negotiated security' })).toBeVisible();
    const language = security(page).getByRole('combobox', { name: 'Security overview language' });
    await language.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(security(page).getByRole('heading', { name: 'Förhandlad säkerhet' })).toBeVisible();
    await expect(fact(page, 'groupClass')).toContainText('Hybridnyckelutbyte observerat');
    await expect(fact(page, 'serverSig')).toContainText('Klassisk signatur');
    expect(await security(page).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await security(page).getByText('Erbjudet och valt', { exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(fact(page, 'groups')).toBeVisible();
    expect(await security(page).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('TLS metadata alone presents its provenance without a selected TLS version or group', async ({ page }) => {
    await page.locator('#fileInput').setInputFiles({
        name: 'metadata.log', mimeType: 'text/plain',
        buffer: Buffer.from('# JvmScope TLS metadata: diagnostic report\njava.runtime.version=25.0.5+9\ncrypto.primitives=ML-KEM, ML-DSA'),
    });
    const runtime = page.locator('#tlsRuntimeOnly');
    await expect(runtime).toContainText('No negotiated TLS parameters can be established');
    await runtime.getByText('Java and TLS configuration', { exact: true }).click();
    await expect(runtime).toContainText('25.0.5+9');
    await runtime.getByRole('button', { name: /Show evidence.*Reported runtime version/ }).click();
    await expect(runtime.locator('.tls-security-preview')).toHaveText('L2 · java.runtime.version=25.0.5+9');
    await expect(page.locator('#tlsTableBody tr')).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(runtime).toBeHidden();
});
