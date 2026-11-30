import { test, expect } from './fixtures.js';

function dump(second, metrics = '') {
    return `2026-10-03 12:00:0${second}\nFull thread dump OpenJDK 64-Bit Server VM (25 mixed mode):\n\n"chart-worker" #7 prio=5 os_prio=0 ${metrics} tid=0x00000007 nid=7 runnable\n   java.lang.Thread.State: RUNNABLE\n        at example.Worker.run(Worker.java:7)`;
}
const upload = (page, text) => page.locator('#fileInput').setInputFiles({ name: 'chart-dump.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
const card = (page, id) => page.locator('.thread-state-chart-card').filter({ has: page.locator(`#${id}`) });

test('TDA hides missing charts and restores them for measured zero values and later snapshots', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await expect(page.locator('#threadStateChartPanel')).not.toBeVisible();
    await upload(page, dump(0));
    await expect(page.locator('#rowCount')).toHaveText('1–1 of 1 threads');
    await page.locator('#sessionInputMode').selectOption('replace');
    await page.locator('#threadStateChartPanel details > summary').first().click();
    await expect(card(page, 'threadStateChart')).toBeVisible();
    for (const id of ['cpuTimeChart', 'elapsedChart', 'allocatedChart', 'allocationRateChart']) await expect(card(page, id)).not.toBeVisible();
    await expect(page.locator('.cpu-timeline-card')).toContainText('At least two correlated snapshots');
    await expect(page.locator('#cpuTimelineChart svg')).toHaveCount(0);
    const gridBounds = await page.locator('.thread-state-chart-grid').boundingBox();
    const stateBounds = await card(page, 'threadStateChart').boundingBox();
    expect(Math.abs(stateBounds.width - gridBounds.width)).toBeLessThan(2);

    await upload(page, [dump(0, 'cpu=0.00ms elapsed=1.00s allocated=0B'), dump(1, 'cpu=0.00ms elapsed=2.00s allocated=0B')].join('\n\n'));
    await expect(page.locator('#dumpSelect option')).toHaveCount(2);
    for (const id of ['cpuTimeChart', 'elapsedChart', 'allocatedChart']) await expect(card(page, id).locator('svg')).toBeVisible();
    await expect(page.locator('#cpuTimeCoverage')).toHaveText('1 of 1 thread shown.');
    await expect(page.locator('#cpuTimeLegend')).toContainText('0 ms');
    await expect(page.locator('#cpuTimelineSearch')).toBeVisible();
    await expect(page.locator('#cpuTimelineLimit')).toBeVisible();
    await expect(card(page, 'allocationRateChart')).not.toBeVisible();
    await expect(page.locator('#cpuTimelineChart .tda-cpu-interval-ranking')).toContainText('0.00%');
    await expect(page.locator('#cpuTimelineChart svg')).toHaveCount(0);
    await page.locator('#dumpSelect').selectOption('1');
    await expect(card(page, 'allocationRateChart').locator('svg')).toBeVisible();
    await expect(page.locator('#allocationRateLegend')).toContainText('0 B/s');
    await page.locator('#dumpSelect').selectOption('0');
    await expect(card(page, 'allocationRateChart')).not.toBeVisible();

    // A user must still be able to clear a timeline query that has no matches.
    await page.locator('#cpuTimelineSearch').fill('does-not-exist');
    await expect(page.locator('.cpu-timeline-card')).toBeVisible();
    await expect(page.locator('#cpuTimelineSummary')).toContainText('No measured CPU series match');
    await page.locator('#cpuTimelineSearch').fill('');
    await expect(page.locator('#cpuTimelineChart .tda-cpu-interval-ranking')).toBeVisible();
    await page.locator('#clearBtn').click();
    await expect(page.locator('#threadStateChartPanel')).not.toBeVisible();
    await upload(page, dump(0));
    await expect(page.locator('#rowCount')).toHaveText('1–1 of 1 threads');
    await expect(card(page, 'cpuTimeChart')).not.toBeVisible();
    await expect(page.locator('.cpu-timeline-card')).toContainText('At least two correlated snapshots');
});

test('TDA Thread.join example explains CPU coverage and names both termination dependencies', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.getByRole('button', { name: 'Browse examples', exact: true }).click();
    await page.locator('[data-example-id="tda-java28-thread-join"]').click();
    await expect(page.locator('#rowCount')).toHaveText('1–5 of 5 threads');

    await page.locator('#jumpToCpu').focus();
    await page.keyboard.press('Enter');
    const timeline = page.getByRole('region', { name: 'Thread CPU timeline' });
    await expect(timeline).toBeFocused();
    await expect(timeline.locator('#cpuTimelineSummary')).toHaveText(
        'One snapshot loaded. At least two correlated snapshots with CPU counters are required.');
    for (const id of ['cpuTimelineSearch', 'cpuTimelineLimit', 'cpuTimelineClear', 'cpuTimelineChart']) {
        await expect(timeline.locator(`#${id}`)).toBeHidden();
    }
    expect((await timeline.boundingBox()).height).toBeLessThan(120);
    await expect(page.locator('#cpuTimeCoverage')).toHaveText('4 of 5 threads shown. 1 thread has no usable CPU counter.');
    await expect(page.locator('#threadStateChart svg text').first()).toHaveText('5');
    await expect(page.locator('#cpuTimeChart svg text').first()).toHaveText('4');

    const row = name => page.getByRole('row', { name: `Open details for ${name}`, exact: true });
    await expect(row('main (#1)').locator('.tda-join-wait')).toHaveText('Thread.join() · Waiting for termination of payment-worker (#23)');
    await expect(row('payment-worker (#23)').locator('.tda-join-wait')).toHaveText('Thread.join() · Waiting for termination of database-worker (#25)');
    await expect(row('payment-worker (#24)').locator('.tda-thread-id')).toHaveText('#24');
    await expect(row('payment-worker (#24)').locator('.tda-join-wait')).toHaveCount(0);
    await expect(row('database-worker (#25)').locator('.tda-thread-id')).toHaveText('#25');
    await expect(row('main (#1)').locator('.thread-diagnostic-summary')).not.toContainText('Object.wait');
    await expect(row('ordinary-object-wait (#26)').locator('.thread-diagnostic-summary')).toContainText('Object.wait');
    await expect(row('ordinary-object-wait (#26)').locator('.tda-join-wait')).toHaveCount(0);

    // Filtering visible rows does not change the selected snapshot's coverage or join targets.
    await page.locator('#searchInput').fill('main');
    await expect(page.locator('#threadTableBody tr')).toHaveCount(1);
    await expect(row('main (#1)').locator('.tda-join-wait')).toContainText('payment-worker (#23)');
    await expect(page.locator('#cpuTimeCoverage')).toHaveText('4 of 5 threads shown. 1 thread has no usable CPU counter.');
});

test('canonical analyzer URLs and legacy bookmarks work with query parameters', async ({ page, appUrl }) => {
    for (const analyzer of ['tda', 'tls']) {
        const query = '?cpuProfile=sensitive&search=a%3Fb?c';
        const legacy = `${appUrl}/javautils/${analyzer}.html${query}`;
        const canonical = `${appUrl}/jvmscope/${analyzer}.html${query}`;
        const redirect = await page.request.get(legacy, { maxRedirects: 0 });
        expect(redirect.status()).toBe(308);
        expect(redirect.headers().location).toBe(`/jvmscope/${analyzer}.html${query}`);
        const head = await page.request.head(`${appUrl}/javautils/${analyzer}.html`, { maxRedirects: 0 });
        expect(head.status()).toBe(308);
        await page.goto(legacy);
        // TDA normalizes query encoding when it restores the CPU profile.
        const actual = new URL(page.url());
        const expected = new URL(canonical);
        expect(actual.pathname).toBe(expected.pathname);
        expect([...actual.searchParams]).toEqual([...expected.searchParams]);
        await expect(page).toHaveTitle(analyzer === 'tda' ? 'JvmScope · Java Thread Dump Analyzer' : 'JvmScope · Java TLS Log Analyzer');
    }
});
