import {test,expect} from './fixtures.js';

test('GC analyzer loads real samples through production routes and keeps evidence local',async({page,appUrl},info)=>{
    const requests=[];page.on('request',r=>requests.push({url:r.url(),method:r.method(),body:r.postData()}));
    await page.goto(appUrl+'/jvmscope/gc.html');
    for(const [id,name] of [['g1','G1'],['legacy','Parallel'],['zgc','ZGC'],['shenandoah','Shenandoah'],['serial','Serial'],['parallel','Parallel'],['cms','CMS'],['safepoints','G1']]){
        await page.locator('#gcExample').selectOption(id);await page.locator('#gcSample').click();
        await expect(page.locator('#gcMetadata')).toContainText(name);
        if (id === 'shenandoah') {
            await expect(page.locator('#gcMetadata')).toContainText('Mode satb (line 16)');
            await expect(page.locator('#gcMetadata')).toContainText('Java 17.0.20.1+1-LTS (line 6)');
        }
        await expect(page.locator('#gcTimeline .gc-mark').first()).toBeVisible();
        await expect(page.locator('#gcError')).toBeHidden();
    }
    const sentinel='PRIVATE_GC_SENTINEL',text=`[1.000s][info][gc] GC(0) Pause Young (${sentinel}) 20M->4M(32M) 250ms`;
    await page.locator('#gcFile').setInputFiles({name:'private.log',mimeType:'text/plain',buffer:Buffer.from(text)});
    await expect(page.locator('#gcRaw')).toHaveText(text);
    await expect(page.locator('#gcEventFindings')).toContainText('Pause exceeds your budget');
    await expect(page.locator('#gcSource')).toBeHidden();
    expect(requests.every(r=>r.method==='GET'&&r.body===null&&new URL(r.url).origin===new URL(appUrl).origin)).toBe(true);
    expect(JSON.stringify(requests)).not.toContain(sentinel);
    expect(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}))).not.toContain(sentinel);
    await page.getByRole('link',{name:'GC guide',exact:true}).click();
    await expect(page).toHaveURL(new RegExp('/knowledge/gc-memory.html'));
    await expect(page.getByText('Read the three GC timeline tracks independently')).toBeVisible();
});

const openGc = async (page, appUrl, name, text) => {
    await page.goto(appUrl + '/jvmscope/gc.html');
    await page.locator('#gcFile').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    await expect(page.locator('#gcFilename')).toHaveText(name);
};

test('GC chart draws the highest heap point of a long capture', async ({ page, appUrl }) => {
    const peak = 10001, rows = ['[0.005s][info][gc] Using G1'];
    for (let i = 0; i < 20000; i++) rows.push(`[${(i * .5 + 1).toFixed(3)}s][info][gc] GC(${i}) Pause Young (Normal) (G1 Evacuation Pause) ${i === peak ? 3900 : 200}M->${i === peak ? 300 : i % 7 === 3 ? 90 : 100}M(4096M) 2.000ms`);
    await openGc(page, appUrl, 'long-capture.log', rows.join('\n'));
    const heights = await page.locator('.gc-heap-point.before').evaluateAll(dots => dots.map(dot => Number(dot.getAttribute('cy'))));
    const axis = await page.locator('#gcTimeline .gc-grid').first().evaluate(line => Number(line.getAttribute('y1')));
    // 3900 of 4096 MiB belongs near the top; every other point is at 200 MiB.
    expect(Math.min(...heights)).toBeLessThan(axis + 20);
    expect(heights.filter(y => y < axis + 20)).toHaveLength(1);
    expect(heights.length).toBeLessThan(4000);
});

test('GC finding zooms to its place in a long capture and marks it', async ({ page, appUrl }) => {
    const rows = [];
    for (let i = 0; i < 20000; i++) rows.push(`[${i * 4 + 1}s][info][gc] GC(${i}) Pause Young (Normal) (G1 Evacuation Pause) 900M->200M(4096M) ${i === 15000 ? 900 : 5}ms`);
    rows.splice(12001, 0, 'java.lang.OutOfMemoryError: Java heap space');rows.push('java.lang.OutOfMemoryError: Metaspace');
    await openGc(page, appUrl, 'day.log', rows.join('\n'));
    const scope = () => page.locator('#gcTimeline>svg').evaluate(n => Number(n.dataset.to) - Number(n.dataset.from)), full = await scope();
    const band = page.locator('.gc-focus-band'), note = page.locator('#gcFocusNote');
    await expect(band).toHaveCount(0);await expect(note).toBeHidden();
    // The JVM line has no timestamp, so the chart marks the interval between its neighbours.
    await page.locator('#gcWarnings').getByRole('button', { name: /line 12002/ }).click();
    expect(await scope()).toBeLessThan(60000);
    await expect(note).toHaveText('Out of memory reported · between 13:20:01.000 and 13:20:05.000');
    await expect(page.locator('.gc-focus-text')).toContainText('Out of memory reported');
    await expect(band).toHaveAttribute('data-from', '48001000');await expect(band).toHaveAttribute('data-to', '48005000');
    await expect(band).toBeInViewport();await expect(page.locator('#gcOverviewFocus')).toBeVisible();
    await expect(page.locator('#gcEventFacts')).toContainText('this line has no timestamp');
    await page.locator('#gcReset').click();expect(await scope()).toBe(full);await expect(band).toBeVisible();
    await page.locator('#gcZoom').click();expect(await scope()).toBeLessThan(60000);
    await page.locator('#gcAllFindings summary').click();
    await page.locator('#gcFindingRows').getByRole('button', { name: /line 20002/ }).click();
    await expect(note).toContainText('after the last recorded event');await expect(band).toBeInViewport();
    await page.locator('#gcFindingRows').getByRole('button', { name: /Pause exceeds your budget/ }).click();
    await expect(note).toContainText('Pause exceeds your budget · 16:40:00');
    await expect(page.locator('.gc-mark.selected')).toBeInViewport();
    // Browsing ordinary marks keeps the visible range and removes the highlight.
    const zoomed = await scope();
    await page.locator('.gc-mark:not(.selected)').first().click();
    expect(await scope()).toBe(zoomed);await expect(band).toHaveCount(0);await expect(note).toBeHidden();
});

test('GC finding with a wide uncertain interval is marked in its whole width', async ({ page, appUrl }) => {
    const pause = (id, s) => `[${s}s][info][gc] GC(${id}) Pause Young (Normal) (G1 Evacuation Pause) 900M->200M(4096M) 5ms`;
    await openGc(page, appUrl, 'quiet.log', [pause(0, 0), pause(1, 1000), 'java.lang.OutOfMemoryError: Java heap space', pause(2, 6000), pause(3, 10000)].join('\n'));
    await page.locator('#gcWarnings').getByRole('button', { name: /line 3/ }).click();
    await expect(page.locator('#gcFocusShare')).toHaveText('10–60% into this JVM segment');
    const [marker, plot] = await Promise.all(['#gcOverviewFocus', '#gcOverview'].map(id => page.locator(id).boundingBox()));
    expect(marker.width / plot.width).toBeCloseTo(.5, 1);
    await page.locator('#gcReset').click();
    const [band, chart] = await Promise.all(['.gc-focus-band', '#gcPlotClip rect'].map(id => page.locator(id).evaluate(n => Number(n.getAttribute('width')))));
    expect(band / chart).toBeCloseTo(.5, 1);
});

test('GC finding shows what else happened around it and zooms out in steps', async ({ page, appUrl }) => {
    const rows = [];
    for (let i = 0; i < 20000; i++) { const bad = i >= 11996 && i <= 12003; rows.push(`[${i * 4 + 1}s][info][gc] GC(${i}) Pause Young (Normal) (G1 Evacuation Pause) 900M->200M(4096M) ${bad ? 240 : 5}ms`); if (i === 11999 || i === 12001) rows.push('java.lang.OutOfMemoryError: Java heap space'); }
    await openGc(page, appUrl, 'burst.log', rows.join('\n'));
    const window = () => page.locator('#gcTimeline>svg').evaluate(n => [Number(n.dataset.from), Number(n.dataset.to)]), full = await window();
    const reset = page.locator('#gcReset'), out = page.locator('#gcZoomOut'), nearby = page.locator('#gcNearby');
    await expect(reset).not.toHaveClass(/gc-zoomed/);await expect(out).toHaveAttribute('aria-disabled', 'true');await expect(nearby).toBeHidden();
    await page.locator('#gcWarnings').getByRole('button', { name: /line 12001/ }).click();
    await expect(page.locator('#gcFocusShare')).toHaveText('60% into this JVM segment');
    await expect(nearby).toContainText('9 other findings nearby');await expect(nearby).toContainText('At most 1 min between them');await expect(nearby).toContainText('does not prove a shared cause');
    await expect(nearby.getByRole('button')).toHaveCount(6);
    await expect(reset).toHaveClass(/gc-zoomed/);
    await page.locator('#gcNearbyZoom').click();
    const [from, to] = await window();
    expect(from).toBeLessThan(47985000);expect(to).toBeGreaterThan(48013000);expect(to - from).toBeLessThan(60000);
    await expect(page.locator('.gc-review-diamond')).toHaveCount(8);await expect(page.locator('.gc-nearby-line.critical')).toHaveCount(1);
    await out.click();
    const wider = await window();
    expect((wider[1] - wider[0]) / (to - from)).toBeCloseTo(3, 1);
    expect((wider[0] + wider[1]) / 2).toBeCloseTo(47999000, -3);
    await page.locator('#gcZoomIn').click();
    const closer = await window();expect((closer[1] - closer[0]) / (to - from)).toBeCloseTo(1, 1);
    for (let i = 0; i < 10 && await out.getAttribute('aria-disabled') === 'false'; i++) await out.click();
    expect(await window()).toEqual(full);await expect(out).toHaveAttribute('aria-disabled', 'true');
    await expect(page.locator('.gc-focus-band')).toBeVisible();
    await nearby.getByRole('button', { name: /Out of memory reported/ }).click();
    await expect(page.locator('#gcFocusNote')).toContainText('between 13:20:05.000 and 13:20:09.000');
    await reset.click();expect(await window()).toEqual(full);await expect(reset).not.toHaveClass(/gc-zoomed/);
    await page.locator('.gc-mark:not(.selected)').last().press('Enter');
    await expect(nearby).toBeHidden();await expect(page.locator('#gcFocusBar')).toBeHidden();
});

test('GC summary names critical signals and problems in other JVM segments', async ({ page, appUrl }) => {
    await openGc(page, appUrl, 'three-starts.log', ['[0.005s][info][gc] Using G1', '[1.0s][info][gc] GC(0) Pause Young (Normal) (G1 Evacuation Pause) 24M->4M(256M) 3.4ms',
        '[0.005s][info][gc] Using The Z Garbage Collector', '[1.0s][info][gc] GC(0) Garbage Collection (Allocation Stall) 256M(100%)->256M(100%)', '[1.1s][info][gc] Out Of Memory (main)',
        '[0.005s][info][gc] Using G1', 'java.lang.OutOfMemoryError: Java heap space'].join('\n'));
    // The first segment is healthy, but the closed summary must not read as an all-clear.
    await expect(page.locator('#gcSummary')).not.toHaveAttribute('open');
    await expect(page.locator('.gc-summary-alert')).toBeVisible();
    await expect(page.locator('.gc-summary-alert')).toHaveText('Critical signals also in segment 2. Critical signal in a JVM segment without completed phases.');
    await expect(page.locator('#gcSession option')).toHaveText(['Segment 1 · G1', 'Segment 2 · ZGC · 1 critical']);
    await page.locator('#gcWarnings').getByRole('button', { name: /Out of memory reported · line 7/ }).click();
    await expect(page.locator('#gcRaw')).toHaveText('java.lang.OutOfMemoryError: Java heap space');
    await page.locator('#gcSession').selectOption({ label: 'Segment 2 · ZGC · 1 critical' });
    await expect(page.locator('.gc-summary-alert')).toContainText('Out of memory reported');
    await expect(page.locator('#gcAnnotations')).toContainText('High occupancy after collection');
});

test('GC bundled ZGC sample shows its out-of-memory line; launch flags alone raise nothing', async ({ page, appUrl }) => {
    await page.goto(appUrl + '/jvmscope/gc.html');
    await page.locator('#gcExample').selectOption('zgc');
    await page.locator('#gcSample').click();
    await expect(page.locator('.gc-summary-alert')).toHaveText('Out of memory reported · Allocation stall × 16 · Relocation stall.');
    await page.locator('#gcType').selectOption({ label: 'Thread stalls' });
    await page.locator('#gcSearch').fill('Relocation');
    await expect(page.locator('#gcRows tr')).toHaveCount(1);
    await expect(page.locator('#gcRows tr')).toContainText('Thread stall');
    await openGc(page, appUrl, 'flags.log', ['CommandLine flags: -XX:+HeapDumpOnOutOfMemoryError -XX:+UseParallelGC ', '1.123: [GC (Allocation Failure) [PSYoungGen: 8192K->468K(9216K)] 8192K->468K(31680K), 0.0008817 secs] [Times: user=0.00 sys=0.00, real=0.00 secs] '].join('\n'));
    await expect(page.locator('.gc-summary-alert')).toHaveCount(0);
    await expect(page.locator('#gcSummary')).toContainText('No warning or critical markers');
});

test('GC page shows why the JVM stopped and where a slow stop hides behind a short GC pause', async ({ page, appUrl }) => {
    await page.goto(appUrl + '/jvmscope/gc.html');
    await page.locator('#gcExample').selectOption('g1');await page.locator('#gcSample').click();
    await expect(page.locator('#gcStopsSummary')).toContainText('48 JVM stops · all for GC');
    await page.locator('#gcExample').selectOption('safepoints');await page.locator('#gcSample').click();
    const stops = page.locator('#gcStops');
    await expect(page.locator('#gcSummaryHeadline')).toContainText('All 3 recorded pauses are within your 200 ms budget, but 2 JVM stops exceed it.');
    await expect(stops).not.toHaveAttribute('open');await expect(page.locator('#gcStopsSummary')).toContainText('6 JVM stops · 4 for other work than GC');
    await expect(page.locator('#gcStopsHint')).toBeHidden();
    await stops.locator('summary').click();
    await expect(page.locator('#gcStopRows tr')).toHaveCount(5);
    await expect(page.locator('#gcStopRows tr').first()).toContainText('Collected thread information');
    // The GC pause is 29 ms, but the application was stopped for 707 ms.
    await stops.getByRole('button', { name: /^G1CollectFull/ }).click();
    await expect(page.locator('#gcTimeline')).toBeInViewport({ ratio: .9 });
    await expect(page.locator('#gcEventTitle')).toHaveText('Pause Full (System.gc())');
    await expect(page.locator('#gcEventFacts')).toContainText('707.50 ms');await expect(page.locator('#gcEventFacts')).toContainText('678.32 ms');
    await expect(page.locator('#gcEventFindings')).toContainText('Slow to reach a safepoint');
    await expect(page.locator('#gcRaw')).toHaveText(/^\[2\.834s\].*Pause Full.*\n\[2\.834s\].*Safepoint "G1CollectFull"/);
    const height = selector => page.locator(selector).evaluate(node => node.getBBox().height);
    expect(await height('.gc-whole-stop')).toBeGreaterThan(5 * await height('.gc-mark.pause.selected'));
    await page.locator('#gcReset').click();
    // Two slow stops: one is a mark of its own, the other lies around its GC pause. The heap dump is drawn once.
    await expect(page.locator('.gc-whole-stop')).toHaveCount(1);
    await page.locator('#gcType').selectOption('safepoint');await expect(page.locator('#gcRows tr')).toHaveCount(4);
    await page.locator('#gcRows').getByRole('button', { name: /HeapDumper/ }).click();
    await expect(page.locator('#gcEventFacts')).toContainText('Wrote a heap dump.');
    await openGc(page, appUrl, 'plain.log', '[1.000s][info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 5ms');
    await expect(stops).toBeHidden();
    await page.locator('#gcCoverage').evaluate(panel => { panel.open = true; });await expect(page.locator('#gcStopsHint')).toBeVisible();
});

test('GC pause stays selectable where the longer stop of its neighbour overlaps it', async ({ page, appUrl }) => {
    const stop = (time, reach, total) => `[${time}s][info][safepoint] Safepoint "G1CollectForAllocation", Reaching safepoint: ${reach * 1e6} ns, At safepoint: ${(total - reach) * 1e6} ns, Total: ${total * 1e6} ns`;
    await openGc(page, appUrl, 'overlap.log', ['[1.000s][info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 30ms', stop('1.000', 0, 30),
        // Log clocks are rounded, so the start of this stop can fall inside the pause before it.
        '[1.040s][info][gc] GC(1) Pause Young (Normal) 20M->4M(32M) 5ms', stop('1.040', 60, 65)].join('\n'));
    await expect(page.locator('.gc-whole-stop')).toHaveCount(1);
    await page.locator('.gc-mark.pause').first().click();
    await expect(page.locator('#gcEventFacts')).toContainText('GC(0)');
});
