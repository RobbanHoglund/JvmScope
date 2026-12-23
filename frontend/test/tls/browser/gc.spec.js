import {test,expect} from './fixtures.js';

test('GC analyzer loads real samples through production routes and keeps evidence local',async({page,appUrl},info)=>{
    const requests=[];page.on('request',r=>requests.push({url:r.url(),method:r.method(),body:r.postData()}));
    await page.goto(appUrl+'/jvmscope/gc.html');
    for(const [id,name] of [['g1','G1'],['legacy','Parallel'],['zgc','ZGC'],['shenandoah','Shenandoah'],['serial','Serial'],['parallel','Parallel'],['cms','CMS']]){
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
    await expect(page.locator('.gc-summary-alert')).toHaveText('Out of memory reported · Allocation stall × 16.');
    await openGc(page, appUrl, 'flags.log', ['CommandLine flags: -XX:+HeapDumpOnOutOfMemoryError -XX:+UseParallelGC ', '1.123: [GC (Allocation Failure) [PSYoungGen: 8192K->468K(9216K)] 8192K->468K(31680K), 0.0008817 secs] [Times: user=0.00 sys=0.00, real=0.00 secs] '].join('\n'));
    await expect(page.locator('.gc-summary-alert')).toHaveCount(0);
    await expect(page.locator('#gcSummary')).toContainText('No warning or critical markers');
});
