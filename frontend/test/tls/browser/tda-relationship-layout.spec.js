import { test, expect } from './fixtures.js';
import { blockingDump, longClassInitializationDump } from '../../tda/blocking-fixture.js';

// Trace recording reads every element. That forces layouts of its own and refreshes the sizes checked here.
test.use({ trace: 'off' });

const lockSection = '.relationship-contention-more';
/** Every thread but the first waits for a lock held by the previous one. */
const lockChainDump = count => blockingDump(0, Array.from({ length: count }, (_, i) => ({
    id: i + 1, held: [`0x${(i + 1).toString(16)}`], ...(i ? { wait: `0x${i.toString(16)}` } : {}),
})));
const complete = count => ({ shapes: { '3 cards, wait 0→1, owner 1→2': count }, faults: [] });

/** Runs in the page. Counts the diagrams by what they show and names the first
 * ones that are incomplete or drawn for another size than they have now. */
function inspectDiagrams(diagrams) {
    const shapes = {};
    const faults = [];
    diagrams.forEach((canvas, index) => {
        const cards = [...canvas.querySelectorAll('[data-rel-node]')]
            .map(({ offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h }) => ({ x, y, w, h }));
        const arrows = [...canvas.querySelectorAll('.relationship-edge')].map(edge => {
            const kind = ['wait', 'owner'].find(name => edge.classList.contains(`is-${name}`));
            return { ...edge.dataset, kind, path: edge.querySelector(`path[marker-end$="-${kind})"]`) };
        });
        const shape = [`${cards.length} cards`, ...arrows.map(({ from, to, kind }) => `${kind} ${from}→${to}`)].join(', ');
        shapes[shape] = (shapes[shape] || 0) + 1;

        const fault = text => faults.push(`diagram ${index}: ${text}`);
        const { width = 0, height = 0 } = canvas.querySelector('svg')?.viewBox.baseVal || {};
        if (width !== canvas.clientWidth) fault(`drawn for width ${width}, has ${canvas.clientWidth}`);
        if (!(height > 0) || Math.abs(height - parseFloat(canvas.style.height)) > 1) fault(`drawn for height ${height}, has ${canvas.style.height || 'none'}`);
        if (cards.some(({ x, y, w, h }) => x < 0 || y < 0 || x + w > width + 1 || y + h > height + 1)) fault('card outside the diagram');
        if (cards.some((a, i) => cards.slice(i + 1).some(b =>
            a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h))) fault('cards overlap');
        // Arrows stop 3 px before the card they point at.
        const touches = ({ x, y }, card) => card && x >= card.x - 4 && x <= card.x + card.w + 4 && y >= card.y - 4 && y <= card.y + card.h + 4;
        for (const { from, to, path } of arrows) {
            if (!path || !touches(path.getPointAtLength(0), cards[from]) || !touches(path.getPointAtLength(path.getTotalLength()), cards[to])) {
                fault(`arrow ${from}→${to} does not join its cards`);
            }
        }
    });
    return { shapes, faults: faults.slice(0, 5) };
}

/** Enough frames for a resize to be observed and every diagram redrawn. */
const settle = page => page.evaluate(() => new Promise(done => {
    let frames = 10;
    const next = () => frames-- ? requestAnimationFrame(next) : done();
    next();
}));

for (const [name, dump, section] of [
    ['visible', longClassInitializationDump(400), null],
    ['collapsed', lockChainDump(400), lockSection],
]) {
    test(`TDA hundreds of ${name} relationship diagrams share page layouts instead of forcing one each`, async ({ page, appUrl }) => {
        // Longer than the two waits below together, so a failure names the diagrams and not the test's time limit.
        test.setTimeout(45_000);
        await page.goto(`${appUrl}/jvmscope/tda.html`);
        const client = await page.context().newCDPSession(page);
        await client.send('Performance.enable');
        const layouts = async () => (await client.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
        const before = await layouts();
        await page.locator('#fileInput').setInputFiles({ name: 'long-chain.txt', mimeType: 'text/plain', buffer: Buffer.from(dump) });
        if (section) await page.locator(`${section} > summary`).click({ timeout: 15_000 });
        const diagrams = page.locator('[data-relationship-diagram]');
        await expect.poll(() => diagrams.evaluateAll(inspectDiagrams), { message: 'every diagram is complete', timeout: 15_000 }).toEqual(complete(399));
        // Opening the section and drawing both change sizes that the diagrams react to.
        await settle(page);
        await expect(diagrams.last()).toBeVisible();
        expect(await diagrams.evaluateAll(inspectDiagrams), 'every diagram stays complete').toEqual(complete(399));
        // Count layouts rather than seconds, so a slow machine gives the same result.
        expect(await layouts() - before, 'page layouts').toBeLessThan(100);
    });
}

/** All lock graphs but the first three are in a collapsed section. */
async function openLockGraphs(page, appUrl, threads, width) {
    await page.setViewportSize({ width, height: 780 });
    await page.addInitScript(`window.inspectDiagrams = ${inspectDiagrams}`);
    await page.goto(`${appUrl}/jvmscope/tda.html`);
    await page.locator('#fileInput').setInputFiles({ name: 'lock-chain.txt', mimeType: 'text/plain', buffer: Buffer.from(lockChainDump(threads)) });
    const diagrams = page.locator('[data-relationship-diagram]');
    await expect(diagrams).toHaveCount(threads - 1);
    await settle(page);
    return diagrams;
}

for (const [name, collapsed, openedBefore] of [
    ['section that was never opened', lockSection, false],
    ['section', lockSection, true],
    ['panel', '.contention-panel-details', true],
]) {
    test(`TDA lock graphs in a collapsed ${name} are drawn for a new window width before it opens`, async ({ page, appUrl }) => {
        const diagrams = await openLockGraphs(page, appUrl, 14, 1440);
        const summary = page.locator(`${collapsed} > summary`);
        if (openedBefore) {
            await page.locator(`${lockSection} > summary`).click();
            await expect.poll(() => diagrams.evaluateAll(inspectDiagrams)).toEqual(complete(13));
            await summary.click();
        }
        await expect(diagrams.last()).toBeHidden();
        await settle(page);
        await page.setViewportSize({ width: 430, height: 780 });
        await settle(page);
        // Read in the same step as opening: a later redraw would come after the first visible frame.
        expect(await summary.evaluate(element => {
            element.click();
            return window.inspectDiagrams([...document.querySelectorAll('[data-relationship-diagram]')]);
        }), 'first visible frame').toEqual(complete(13));
        await expect(diagrams.last()).toBeVisible();
        await settle(page);
        expect(await diagrams.evaluateAll(inspectDiagrams), 'after redrawing').toEqual(complete(13));
    });
}

for (const [name, loadedWidth] of [['', 430], [' after a resize', 1440]]) {
    test(`TDA a jump into collapsed lock graphs${name} keeps its target on screen`, async ({ page, appUrl }) => {
        const diagrams = await openLockGraphs(page, appUrl, 35, loadedWidth);
        await page.setViewportSize({ width: 430, height: 780 });
        await settle(page);
        const section = page.locator(lockSection);
        await expect(section).not.toHaveAttribute('open');
        const target = section.locator('.relationship-thread-btn').nth(40);
        // The browser opens the section and scrolls by itself, as it does for a search match.
        await target.evaluate(button => { button.id = 'jump-target'; location.hash = button.id; });
        await expect(section).toHaveAttribute('open', '');
        await settle(page);
        await expect(target).toBeInViewport({ ratio: 0.9 });
        expect(await diagrams.evaluateAll(inspectDiagrams)).toEqual(complete(34));
    });
}
