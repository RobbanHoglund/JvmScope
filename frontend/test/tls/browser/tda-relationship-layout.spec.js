import { test, expect } from './fixtures.js';
import { blockingDump, longClassInitializationDump } from '../../tda/blocking-fixture.js';

// Trace recording reads every element and forces layouts of its own.
test.use({ trace: 'off' });

for (const [name, dump, section] of [
    ['visible', longClassInitializationDump(), null],
    ['collapsed', blockingDump(0, Array.from({ length: 400 }, (_, i) => ({ id: i + 1, held: [`0x${(i + 1).toString(16)}`],
        ...(i ? { wait: `0x${i.toString(16)}` } : {}) }))), '.relationship-contention-more'],
]) {
    test(`TDA hundreds of ${name} relationship diagrams share page layouts instead of forcing one each`, async ({ page, appUrl }) => {
        await page.goto(`${appUrl}/jvmscope/tda.html`);
        const client = await page.context().newCDPSession(page);
        await client.send('Performance.enable');
        const layouts = async () => (await client.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
        const before = await layouts();
        await page.locator('#fileInput').setInputFiles({ name: 'long-chain.txt', mimeType: 'text/plain', buffer: Buffer.from(dump) });
        const diagrams = page.locator('[data-relationship-diagram]');
        await expect.poll(() => diagrams.count(), { timeout: 15_000 }).toBeGreaterThan(300);
        if (section) await page.locator(`${section} > summary`).click();
        await expect.poll(() => diagrams.evaluateAll(all => all.every(diagram => diagram.style.height && diagram.querySelector('svg path[marker-end]'))),
            { timeout: 15_000 }).toBe(true);
        // Count layouts rather than seconds, so a slow machine gives the same result.
        expect(await layouts() - before).toBeLessThan(100);
    });
}
