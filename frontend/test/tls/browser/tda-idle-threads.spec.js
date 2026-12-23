import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';

const capture = name => fileURLToPath(new URL(`../../tda/fixtures/attribution/${name}`, import.meta.url));

async function open(page, appUrl, name) {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#fileInput').setInputFiles(capture(name));
    await expect(page.locator('#threadTableBody tr').first()).toBeVisible();
}

test('TDA shows no contention for an application with only idle pools', async ({ page, appUrl }) => {
    await open(page, appUrl, 'idle-pools-and-selector-jdk27.txt');
    await page.getByRole('link', { name: 'Dependency map', exact: true }).or(page.getByRole('button', { name: 'Dependency map', exact: true })).first().click();
    const metrics = page.locator('#dependencyGraphMetrics');
    await expect(metrics).toContainText('0 contended resources');
    await expect(metrics).toContainText('0 waits without an observed owner');
    await expect(page.getByText('No thread competes for a lock in this snapshot.')).toBeVisible();
    await page.getByRole('button', { name: 'Show other waits (5)' }).click();
    await expect(page.locator('#dependencyGraphStage')).toBeFocused();
    const resources = page.locator('.dependency-graph-node-lock');
    // Four objects that threads wait for, and the two monitors that the selector thread holds.
    await expect(resources).toHaveCount(6);
    await expect(resources.filter({ hasText: / W$/ })).toHaveCount(0);
    await expect(page.locator('.dependency-graph-edge-await')).toHaveCount(5);

    const popup = page.waitForEvent('popup');
    await page.locator('#openRawDumpBtn').click();
    const raw = await popup;
    await expect(raw.getByText('pool-1-thread-1').first()).toBeVisible();
    await expect(raw.locator('body')).not.toContainText('CONTENDED WAIT');
    await raw.close();
});

test('TDA does not mark idle workers as changed when garbage collection moved a lock', async ({ page, appUrl }) => {
    await open(page, appUrl, 'moved-locks.txt');
    await page.getByRole('button', { name: /Next snapshot/ }).click();
    const worker = page.locator('#threadTableBody tr').filter({ hasText: 'pool-1-thread-1' });
    await expect(worker).toBeVisible();
    await expect(worker).not.toContainText('Δ');
});
