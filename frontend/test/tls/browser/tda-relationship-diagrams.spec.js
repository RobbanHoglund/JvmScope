import { test, expect } from './fixtures.js';

test('TDA Dependency map draws a compact directed Thread.join chain with exact JVM IDs', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.getByRole('button', { name: 'Browse examples', exact: true }).click();
    await page.locator('[data-example-id="tda-java28-thread-join"]').click();
    await expect(page.locator('#rowCount')).toHaveText('1–5 of 5 threads');
    await page.getByRole('button', { name: 'Dependency map', exact: true }).click();

    const map = page.locator('#dependencyGraphPanel');
    const stage = map.locator('#dependencyGraphStage');
    const labels = map.locator('.dependency-graph-node-label');
    const chainNames = ['main #1', 'payment-worker #23', 'database-worker #25'];
    const expectHorizontalChain = async () => {
        await expect(labels).toHaveCount(3);
        for (const name of chainNames) await expect(map.getByText(name, { exact: true })).toBeVisible();
        await expect.poll(() => map.locator('.dependency-graph-node').evaluateAll((nodes, names) =>
            names.map(name => {
                const node = nodes.find(candidate => candidate.querySelector('.dependency-graph-node-label').textContent === name);
                const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
                return { x, y };
            }), chainNames).then(([first, middle, last]) =>
            first.x < middle.x && middle.x < last.x && Math.max(first.y, middle.y, last.y) - Math.min(first.y, middle.y, last.y) < 2
        )).toBe(true);
        expect((await stage.boundingBox()).height).toBeLessThan(280);
    };
    await expectHorizontalChain();
    const joinLabels = map.locator('.dependency-graph-edge-label.is-join');
    await expect(joinLabels).toHaveCount(2);
    for (const label of await joinLabels.all()) {
        await expect(label).toBeVisible();
        await expect(label).toContainText('Thread.join()');
        await expect(label).toContainText('waits for termination');
    }
    await expect(map.locator('#dependencyGraphReadingGuide')).toHaveText(
        'A Thread.join() arrow means the source thread is waiting for the target thread to terminate.');
    const arrows = map.locator('.dependency-graph-edge-dependency');
    expect(await arrows.evaluateAll(paths => paths.map(path => {
        const start = path.getPointAtLength(0);
        const end = path.getPointAtLength(path.getTotalLength());
        return end.x > start.x && Math.abs(end.y - start.y) < 2 && path.hasAttribute('marker-end');
    }))).toEqual([true, true]);

    // An expanded scope reveals the same-named worker with a different ID and restores the regular map.
    await map.locator('#dependencyGraphScope').selectOption('all');
    await expect(map.getByText('payment-worker #24', { exact: true })).toBeVisible();
    await expect(map).not.toHaveClass(/has-compact-join-chain/);
    await map.getByText('Display options', { exact: true }).click();
    await map.locator('#dependencyGraphShowAwaits').check();
    await expect(map.locator('#dependencyGraphReadingGuide')).toContainText('Read resource arrows');
    await expect(joinLabels).toHaveCount(2);
    await map.locator('#dependencyGraphViewMode').selectOption('dependency');
    await map.locator('#dependencyGraphScope').selectOption('connected');
    await expectHorizontalChain();

    const worker = map.getByRole('button', { name: /^payment-worker #23;/ });
    await worker.focus();
    await page.keyboard.press('Enter');
    await expect(map.locator('#dependencyGraphInspector')).toContainText('payment-worker #23');
    await map.getByRole('button', { name: 'Close inspector' }).click();
    await page.setViewportSize({ width: 430, height: 760 });
    await expectHorizontalChain();
    await expect.poll(() => stage.evaluate(element => {
        const stageBounds = element.getBoundingClientRect();
        return [...element.querySelectorAll('.dependency-graph-node-label')].every(label => {
            const bounds = label.getBoundingClientRect();
            return bounds.width > 0 && bounds.left >= stageBounds.left && bounds.right <= stageBounds.right;
        });
    })).toBe(true);
    await expect(joinLabels.first()).toBeVisible();
});
import { readFileSync } from 'node:fs';

async function expectClearLayout(graph) {
    await expect.poll(() => graph.evaluate(el => {
        const cards = [...el.querySelectorAll('[data-rel-node]')].map(n => n.getBoundingClientRect());
        const labels = [...el.querySelectorAll('.relationship-edge text')].map(n => n.getBoundingClientRect());
        const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const bounds = el.getBoundingClientRect();
        return cards.some((a, i) => cards.some((b, j) => i !== j && overlap(a, b)))
            || labels.some(a => cards.some(b => overlap(a, b)))
            || [...cards, ...labels].some(a => a.left < bounds.left || a.right > bounds.right);
    })).toBe(false);
}

test('TDA inline graphs retain two/three-thread cycles and expand every class-init waiter', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#loadSampleBtn').click();
    await expect(page.locator('.deadlock-panel-details')).toHaveAttribute('open', '');
    await expect(page.locator('.smart-analysis-count-critical')).toHaveText('1 CRITICAL CATEGORY');
    await expect(page.locator('.app-section-summary-subtitle').filter({ hasText: '2 JVM-reported deadlock cycles in this snapshot' })).toBeVisible();
    const cycles = page.locator('#deadlockPanel .relationship-figure');
    await expect(cycles).toHaveCount(2);
    await expect(cycles.nth(0)).toBeVisible();
    await expect(cycles.nth(1)).toBeHidden();
    await expect(cycles.nth(0).locator('.relationship-edge')).toHaveCount(4);
    for (const width of [1440, 735, 600, 420]) {
        await page.setViewportSize({ width, height: 1000 });
        for (let i = 0; i < 2; i++) {
            await page.locator('.deadlock-cycle-btn').nth(i).click();
            await expect(cycles.nth(i)).toBeVisible();
            await expect(cycles.nth(1 - i)).toBeHidden();
            await expect(cycles.nth(i).locator('.relationship-edge')).toHaveCount(i ? 6 : 4);
            await expectClearLayout(cycles.nth(i));
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.locator('.class-initialization-panel-summary').click();
    const graph = page.locator('#classInitializationPanel .relationship-figure').first();
    const waiters = graph.locator('[data-rel-node="0"]');
    const expected = Number((await waiters.locator('.relationship-node-count').textContent()).match(/\d+/)[0]);
    await expect(waiters.locator('.relationship-thread-btn:visible')).toHaveCount(3);
    await waiters.locator('.relationship-more summary').click();
    await expect(waiters.locator('.relationship-thread-btn:visible')).toHaveCount(expected);
    await expectClearLayout(graph);
    const thread = waiters.locator('.relationship-thread-btn').last();
    await thread.click();
    await expect(page.locator('#threadModal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(thread).toBeFocused();
    await page.locator('#clearBtn').click();
    await expect(page.locator('[data-relationship-diagram]')).toHaveCount(0);
});

function largeCycle(count) {
    const name = i => `worker-${i}-with-a-long-descriptive-name-for-layout-verification`;
    const lock = i => `0x${(4096 + i).toString(16)}`;
    const threads = Array.from({ length: count }, (_, i) => `"${name(i)}" #${i + 1} prio=5 tid=0x${i + 1} nid=0x${i + 1} waiting for monitor entry
 java.lang.Thread.State: BLOCKED (on object monitor)
 at example.Worker.run(Worker.java:12)
 - waiting to lock <${lock(i)}> (a example.VeryLongLockTypeForReadableGraphs)
 - locked <${lock((i + count - 1) % count)}> (a example.VeryLongLockTypeForReadableGraphs)
`).join('\n');
    const report = Array.from({ length: count }, (_, index) => {
        const i = (index * 2) % count; // Deliberately not dependency order.
        return `"${name(i)}":
 waiting to lock monitor 0x${i + 1} (object ${lock(i)}, a example.VeryLongLockTypeForReadableGraphs),
 which is held by "${name((i + 1) % count)}"`;
    }).join('\n\n');
    return `Full thread dump OpenJDK 64-Bit Server VM:\n\n${threads}\nFound one Java-level deadlock:\n=============================\n${report}\n\nJava stack information for the threads listed above:\n`;
}

test('TDA five-thread cycle with long labels retains every dependency without overlaps', async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#fileInput').setInputFiles({ name: 'five-thread-cycle.txt', mimeType: 'text/plain', buffer: Buffer.from(largeCycle(5)) });
    await expect(page.locator('.deadlock-panel-details')).toHaveAttribute('open', '');
    await expect(page.locator('.deadlock-cycle-btn')).toHaveCount(0);
    const graph = page.locator('#deadlockPanel .relationship-figure');
    await expect(graph).toHaveCount(1);
    await expect(graph.locator('.relationship-node')).toHaveCount(10);
    await expect(graph.locator('.relationship-edge')).toHaveCount(10);
    await expect(graph.locator('.relationship-edge.is-closing')).toHaveCount(1);
    for (const width of [1440, 735, 600, 420]) {
        await page.setViewportSize({ width, height: 900 });
        await expectClearLayout(graph);
    }
});

for (const [fixture, panelId] of [
    ['runtime/jdk27-dump-to-file.json', 'contentionPanel'],
    ['class-initialization-stall.txt', 'classInitializationPanel'],
]) test(`TDA priority graph is immediately visible in standalone ${panelId}`, async ({ page, appUrl }) => {
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#fileInput').setInputFiles({ name: 'capture.txt', mimeType: 'text/plain', buffer: readFileSync(new URL('../../tda/fixtures/' + fixture, import.meta.url)) });
    const panel = page.locator('#' + panelId);
    await expect(panel.locator('.relationship-figure').first()).toBeVisible();
    await panel.locator('summary').first().click();
    await page.locator('.tda-priority').getByRole('button', { name: 'Show graph', exact: true }).click();
    await expect(panel.locator('.relationship-figure').first()).toBeVisible();
    await expect(panel.locator('summary').first()).toBeFocused();
});
