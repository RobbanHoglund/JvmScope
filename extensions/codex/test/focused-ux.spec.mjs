import { test, expect } from '@playwright/test';
import { startHost } from './ui-host.mjs';
let host;
test.beforeAll(async () => { test.setTimeout(120_000); host = await startHost({ conclusionOnly: true }); });
test.afterAll(async () => host?.close());

test('show the main stack displays the requested evidence immediately in a newly opened panel', async ({ page }) => {
    await page.goto(host.url + '?case=assessmentThread&native&mode=fullscreen');
    const f = page.frameLocator('iframe');
    await expect(f.locator('.thread-stack')).toHaveAttribute('open', '');
    await expect(f.locator('.evidence')).toBeVisible();
    await expect(f.locator('.evidence')).toContainText('CompletableFuture.get');
    await expect(f.locator('.evidence')).toContainText('HttpClientImpl.send');
    await expect(f.locator('.frame-location')).toHaveText('StatusClient.java:152');
    // A disclosure is still available to compact long/multiple stacks.
    await f.locator('.thread-stack summary').focus(); await page.keyboard.press('Enter');
    await expect(f.locator('.evidence')).not.toBeVisible();
    await page.keyboard.press('Enter');
    await expect(f.locator('.evidence')).toBeVisible();
});

test('a single snapshot uses one rate qualification instead of two unavailable metric cards', async ({ page }) => {
    await page.goto(host.url + '?case=assessmentThread&native&mode=fullscreen');
    const f = page.frameLocator('iframe');
    await expect(f.locator('.thread-focus-card')).toHaveCount(1);
    await expect(f.locator('.thread-rates')).toHaveCount(0);
    await expect(f.locator('.thread-metrics-note')).toContainText('No comparable baseline');
    await expect(f.locator('.focus-scope')).toHaveCount(0);
    await expect(f.locator('.evidence')).toBeVisible();
});

test('zero measured CPU remains visible and a missing allocation rate is not invented', async ({ page }) => {
    await page.goto(host.url + '?case=assessmentThread&native&mode=fullscreen'); const f = page.frameLocator('iframe');
    await expect(f.locator('.thread-focus-card')).toHaveCount(1);
    await page.evaluate(async () => {
        // Synthetic presentation edge case, using a real focused MCP result.
        const r = await (await fetch('/data?case=assessmentThread')).json();
        const t = r._meta.jvmscopeThreadDetails.threads[0]; t.cpu.percent = 0;
        t.context.cpuTimeNs = '9007199254740993';
        t.cpu.basis = 'thread-observation';
        t.cpu.intervalMs = 1200;
        t.baseline = { snapshotNumber: 1 };
        document.querySelector('iframe').contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: r }, '*');
    });
    await expect(f.locator('.thread-rates strong')).toHaveText(['≈ 0%', 'Unavailable']);
    await expect(f.locator('.thread-cumulative-cpu')).toHaveText('Cumulative CPU time: 9007199254740993 ns');
    await expect(f.locator('.thread-interval')).toHaveText('Interval between thread observations: 1200 ms');
    await expect(f.locator('.focus-scope')).toContainText('one logical CPU');
    await expect(f.locator('.thread-metrics-note')).toHaveCount(0);
});

test('stack reading controls preserve exact evidence and remain usable in a narrow panel', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(host.url + '?case=assessmentThread&native&mode=fullscreen');
    const f = page.frameLocator('iframe'), source = f.locator('.thread-stack .evidence');
    await expect(source).toBeVisible();
    const original = await source.textContent();
    expect(Number.parseFloat(await source.evaluate(n => getComputedStyle(n).fontSize))).toBeGreaterThanOrEqual(13);
    const wrap = f.getByRole('button', { name: 'Wrap lines', exact: true });
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    await wrap.click();
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    expect(await source.evaluate(n => getComputedStyle(n).whiteSpace)).toBe('pre');
    expect(await f.locator('body').evaluate(n => n.scrollWidth > n.clientWidth + 1)).toBe(false);
    await f.getByRole('button', { name: 'Limit stack height', exact: true }).click();
    const height = f.getByRole('button', { name: 'Expand stack', exact: true });
    await height.focus(); await page.keyboard.press('Enter');
    await expect(f.getByRole('button', { name: 'Limit stack height', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(await source.evaluate(n => getComputedStyle(n).maxHeight)).toBe('none');
    await expect(source).toHaveText(original);
    await f.locator('.surface-back').click(); await f.locator('.open-analysis').click();
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    await expect(f.getByRole('button', { name: 'Limit stack height', exact: true })).toBeVisible();
    await expect(source).toHaveText(original);
});

test('an assessed overview uses concise source evidence and manual inspection has a neutral label', async ({ page }) => {
    await page.goto(host.url + '?case=noFindings&native&mode=fullscreen');
    const f = page.frameLocator('iframe');
    await expect(f.locator('.ai-conclusion-summary')).toContainText('main is parked');
    await expect(f.locator('.thread-observation')).toHaveCount(0);
    await expect(f.locator('.overview-next')).toHaveCount(0);
    await expect(f.locator('.overview-frame')).toContainText('StatusClient.java:152');
    expect(await f.locator('.overview-thread').evaluate(n => n.getBoundingClientRect().height)).toBeLessThan(150);
    await f.getByRole('button', { name: 'Inspect stack', exact: true }).click();
    await expect(f.locator('.evidence')).toContainText('StatusClient.java:152');
    await f.getByRole('button', { name: 'All threads · snapshot 1', exact: true }).click();
    await f.getByRole('button', { name: 'Inspect thread: worker-2', exact: true }).click();
    await expect(f.locator('.focus-evidence-only')).toHaveText('Stack evidence');
    await expect(f.locator('.ai-conclusion')).toHaveCount(0);
    await f.getByRole('button', { name: 'All threads · snapshot 1', exact: true }).click();
    await expect(f.locator('.ai-conclusion-summary')).toContainText('main is parked');
});
