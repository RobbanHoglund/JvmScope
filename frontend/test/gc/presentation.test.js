import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventWindow, captureSummary, criticalAlert, panWindow, describeFinding, excludedSignals, findingWindow, nearbyFindings, offsetText, placeFinding, placementText, sampleHeap, scaleWindow, spanText, sampleMarks, segmentReviews } from '../../assets/javautils/gc/presentation.js';
import { parseGcLog, analyzeGc, analyzeSegments } from '../../assets/javautils/gc/parser.js';
import { formatGcTime } from '../../assets/javautils/gc/time.js';

const analyze = text => analyzeGc(parseGcLog(text));
test('summary separates short pauses from memory pressure and explicit full GC', () => {
    const pressure = captureSummary(analyze('[1s][info][gc] GC(1) Pause Young (Normal) 20M->30M(32M) 2ms'));
    assert.match(pressure.headline, /within your 200 ms budget/);
    assert.match(pressure.detail, /Memory pressure/);
    assert.equal(pressure.severity, 'warning');
    const explicit = captureSummary(analyze('[1s][info][gc] GC(1) Pause Full (System.gc()) 20M->4M(32M) 2ms'));
    assert.equal(explicit.severity, 'info');
    assert.doesNotMatch(explicit.detail, /Memory pressure/);
});
test('summary respects pause threshold boundary and critical JVM signals', () => {
    const summary = captureSummary(analyze('[1s][info][gc] GC(1) Pause Young (Normal) 20M->4M(32M) 200ms\n[2s][info][gc] GC(2) Pause Young (Normal) 20M->4M(32M) 201ms\n[3s][error][gc] java.lang.OutOfMemoryError: Java heap space'), ['partial capture']);
    assert.match(summary.headline, /^1 recorded pause exceeds/);
    assert.match(summary.detail, /critical JVM signal/);
    assert.match(summary.detail, /coverage notes/);
    assert.equal(summary.severity, 'critical');
});
test('concurrent-only capture does not claim pauses met the budget', () => {
    const summary = captureSummary({events:[],findings:[],stats:{pauses:0},pauseBudgetMs:200});
    assert.match(summary.headline, /No completed stop-the-world pauses/);
});
test('zoom frames neighboring short events without an arbitrary 100 ms margin', () => {
    const events = Array.from({length:10}, (_,id)=>({id,startMs:1000+id*3,endMs:1002+id*3,durationMs:2}));
    const [from,to] = eventWindow(events,events[8],1000,1029);
    assert.ok(from > 1010);assert.equal(to,1029);
    assert.ok(from <= events[6].startMs);assert.ok(to >= events[9].endMs);
});
test('zoom preserves real gaps and supports multi-day timestamps and untimed records', () => {
    const day=86400000,events=[{id:0,startMs:day,endMs:day+2,durationMs:2},{id:1,startMs:3*day,endMs:3*day+2,durationMs:2}];
    assert.deepEqual(eventWindow(events,events[1],day,3*day+2),[day,3*day+2]);
    assert.equal(eventWindow(events,{startMs:null},day,3*day),null);
});

test('a finding is placed by its recorded time or by line order, never by a guess', () => {
    const pause = (id, s) => `[${s}s][info][gc] GC(${id}) Pause Young (Normal) 20M->4M(32M) 2ms`, oom = 'java.lang.OutOfMemoryError: Java heap space', format = ms => (ms / 1000).toFixed(3);
    const place = (rows, line) => {
        const model = analyze(rows.join('\n')), finding = model.findings.find(f => f.line === line), at = placeFinding(model, finding);
        return { model, finding, at, text: placementText(at, format) };
    };
    const between = place([pause(0, 1), pause(1, 5), oom, pause(2, 9)], 3);
    assert.deepEqual([between.at.from, between.at.to, between.at.time], [5000, 9000, null]);
    assert.equal(between.text, 'between 5.000 and 9.000');
    // A JVM often fails after its last collection, outside the range of the chart.
    assert.equal(place([pause(0, 1), pause(1, 5), oom], 3).text, 'after the last recorded event, 5.000');
    const late = place([pause(0, 1), pause(1, 5), '[60s][error][gc] ' + oom], 3);
    assert.deepEqual([late.at.position, late.at.from, late.at.time], ['after', 5000, 60000]);
    assert.equal(late.text, '60.000, after the last recorded event');
    assert.equal(place([oom, pause(0, 1), pause(1, 5)], 1).text, 'before the first recorded event, 1.000');
    assert.equal(place([pause(0, 1), '[3s][error][gc] ' + oom, pause(1, 5)], 2).text, '3.000');
    // Without any usable time, or in a JVM segment without phases, there is no place to show.
    const untimed = analyze(['[info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 2ms', oom].join('\n'));
    assert.equal(placeFinding(untimed, untimed.findings.find(f => f.rule === 'jvm-signal')), null);
    assert.equal(placeFinding(between.model, { id: null, eventId: null, line: 9, startMs: null }), null);
});
test('opening a finding frames it with its neighbours in a long capture', () => {
    const rows = Array.from({ length: 20000 }, (_, i) => `[${i * 4 + 1}s][info][gc] GC(${i}) Pause Young (Normal) 20M->4M(32M) ${i === 15000 ? 900 : 2}ms`);
    rows.splice(12001, 0, 'java.lang.OutOfMemoryError: Java heap space');rows.push('java.lang.OutOfMemoryError: Metaspace');
    const model = analyze(rows.join('\n'));
    assert.equal(model.findings.length, 3);
    for (const finding of model.findings) {
        const at = placeFinding(model, finding), [from, to] = findingWindow(model, finding, at);
        assert.ok(from <= at.from && to >= at.to, 'the finding is inside the window');
        assert.ok(from >= model.start && to <= model.end && to - from < 60000, `${to - from} ms`);
        const shown = model.events.filter(e => e.endMs >= from && e.startMs <= to).length;
        assert.ok(shown >= 2 && shown <= 8, `${shown} events`);
    }
});
test('findings close in time are listed once per event with a stated distance', () => {
    const slow = new Set([1000, 1001, 1002, 1900]);
    const rows = Array.from({ length: 2000 }, (_, i) => `[${i * 4 + 1}s][info][gc] GC(${i}) Pause Young (Normal) ${i === 1001 ? '32M->31M' : '20M->4M'}(32M) ${slow.has(i) ? 900 : 2}ms`);
    rows.splice(1002, 0, 'java.lang.OutOfMemoryError: Java heap space');
    const model = analyze(rows.join('\n')), finding = model.findings.find(f => f.rule === 'jvm-signal'), place = placeFinding(model, finding);
    const near = nearbyFindings(model, place, { finding, eventId: null });
    assert.equal(near.radius, 60000);
    // GC(1001) has two findings but is one event; GC(1900) is an hour away.
    assert.deepEqual(near.items.map(i => i.place.from), [4000100, 4004100, 4008100]);
    assert.deepEqual(near.items.map(offsetText), ['at least 4 s before', 'earlier in the log', 'later in the log']);
    assert.ok(near.window[0] <= 4000100 && near.window[1] >= 4009000 && near.window[1] - near.window[0] < 15000);
    const lone = model.findings.find(f => f.startMs === 7600100);
    assert.deepEqual(nearbyFindings(model, placeFinding(model, lone), { finding: lone, eventId: lone.eventId }).items, []);
    // A short capture uses a shorter distance, so that nearby never means everything.
    const brief = analyze(rows.slice(995, 1010).join('\n')), first = brief.findings.find(f => f.rule === 'jvm-signal');
    assert.equal(nearbyFindings(brief, placeFinding(brief, first), { finding: first, eventId: null }).radius, 1000);
    assert.deepEqual([60000, 90000, 5000, 1500, 240, .5].map(spanText), ['1 min', '1.5 min', '5 s', '1.5 s', '240 ms', '0.5 ms']);
});
test('a line without a timestamp never claims an exact or contradicting distance', () => {
    const pause = (id, s) => `[${s}s][info][gc] GC(${id}) Pause Young (Normal) 20M->4M(32M) 900ms`, oom = 'java.lang.OutOfMemoryError: Java heap space';
    const near = (rows, line) => { const model = analyze(rows.join('\n')), finding = model.findings.find(f => f.line === line); return nearbyFindings(model, placeFinding(model, finding), { finding, eventId: finding.eventId }).items.map(i => [i.finding.line, offsetText(i)]); };
    // Two hours pass between the collections; the error can be anywhere between them.
    const gap = [pause(0, 1), pause(1, 100), oom, pause(2, 7300), pause(3, 20000)];
    assert.deepEqual(near(gap, 3), [[2, 'earlier in the log'], [4, 'later in the log']]);
    assert.deepEqual(near(gap, 4), [[3, 'earlier in the log']]);
    // After the last collection there is no upper limit at all.
    const end = [pause(0, 1), pause(1, 7300), oom, oom, '[7330s][error][gc] ' + oom];
    assert.deepEqual(near(end, 3), [[2, 'earlier in the log'], [4, 'later in the log'], [5, 'later in the log']]);
    // A short capture has a short limit, but the collection that just ended is always close.
    assert.deepEqual(near([pause(0, 1), oom, pause(1, 9)], 2), [[1, 'earlier in the log'], [3, 'later in the log']]);
    assert.deepEqual(near(end, 5), [[2, '30 s before'], [3, 'earlier in the log'], [4, 'earlier in the log']]);
});
test('zoom steps keep the finding centred and stop at the capture boundaries', () => {
    assert.deepEqual(scaleWindow([400, 500], 3, 450, 0, 1000), [300, 600]);
    assert.deepEqual(scaleWindow([300, 600], 1 / 3, 450, 0, 1000), [400, 500]);
    assert.deepEqual(scaleWindow([0, 100], 3, 50, 0, 1000), [0, 300]);
    assert.deepEqual(scaleWindow([900, 1000], 3, 990, 0, 1000), [700, 1000]);
    assert.deepEqual(scaleWindow([100, 900], 3, 200, 0, 1000), [0, 1000]);
    // Epoch clocks are fractional; the last step must still reach the exact end.
    for (let i = 1; i <= 200; i++) { const start = 1767225600000 + i / 7, end = start + i * 12345.678; assert.deepEqual(scaleWindow([start + i, start + i + 1], 1e12, start + i, start, end), [start, end]); }
    assert.deepEqual(scaleWindow([10, 11], 1 / 3, 10.5, 0, 1000), [10, 11]);
});

test('overview panning preserves width at both boundaries and at fine zoom', () => {
    assert.deepEqual(panWindow([100,400],-500),[0,300]);
    assert.deepEqual(panWindow([100,400],900),[700,1000]);
    const fine=panWindow([500,500.001],.002);
    assert.ok(Math.abs(fine[1]-fine[0]-.001)<1e-9);
    assert.deepEqual(panWindow([0,1000],50),[0,1000]);
});
test('signal explanations distinguish recorded causes and preserve original evidence', () => {
    for(const [text,title] of [['(concurrent mode failure): 123K','CMS concurrent mode failure'],['GC(7) Promotion failed','Promotion failed'],['To-space exhausted','Evacuation failure reported'],['java.lang.OutOfMemoryError: Metaspace','Out of memory reported']]){
        const f={rule:'jvm-signal',title:'Collector pressure signal',detail:text};
        const copy=describeFinding(f);assert.equal(copy.title,title);assert.equal(f.detail,text);
        assert.notEqual(copy.detail,text);
    }
    const unknown=describeFinding({rule:'jvm-signal',title:'Collector pressure signal',detail:'Unknown diagnostic'});
    assert.equal(unknown.title,'Collector pressure signal');assert.doesNotMatch(unknown.detail,/leak|promotion|evacuation/);
});

test('dense charts keep the highest and lowest heap point in every pixel column', () => {
    const at = (id, before, after) => ({ id, startMs: id, endMs: id + .5, heap: { before, after, capacity: 4096 } });
    // A later event that ends lower used to replace the peak in the same column.
    const events = [at(0, 200, 100), at(1, 3900, 300), at(2, 200, 90), at(3, 200, 100), at(10, 500, 700)];
    const shown = sampleHeap(events, ms => Math.floor(ms / 10));
    assert.deepEqual(shown.map(e => e.id), [1, 2, 10]);
    const many = Array.from({ length: 20000 }, (_, id) => at(id, 600 + id * 7919 % 1400, 200 + id * 104729 % 400));
    const column = ms => Math.floor(ms / 20), sampled = sampleHeap(many, column);
    assert.ok(sampled.length <= 2001);
    const extreme = (list, pick, value) => list.reduce((m, e) => m.set(column(e.endMs), pick(m.get(column(e.endMs)) ?? value(e), value(e))), new Map());
    assert.deepEqual([...extreme(sampled, Math.max, e => e.heap.before)].sort(), [...extreme(many, Math.max, e => e.heap.before)].sort());
    assert.deepEqual([...extreme(sampled, Math.min, e => e.heap.after)].sort(), [...extreme(many, Math.min, e => e.heap.after)].sort());
});
test('dense charts keep both the longest pause and the pause that needs review', () => {
    const pause = (id, durationMs) => ({ id, kind: 'pause', startMs: id, durationMs });
    const events = [pause(0, 5), pause(1, 190), pause(2, 1), pause(3, 7)];
    const shown = sampleMarks(events, () => 0, { reviewed: new Set([2]), selected: 3 });
    assert.deepEqual(shown.map(e => e.id).sort(), [1, 2, 3]);
});
test('the summary names critical signals and points to other segments', () => {
    const parsed = parseGcLog(['[0.005s][info][gc] Using G1', '[1s][info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 2ms',
        '[0.005s][info][gc] Using The Z Garbage Collector', '[1s][info][gc] Allocation Stall (main) 3ms', '[2s][info][gc] Allocation Stall (main) 3ms', '[2s][info][gc] Out Of Memory (main)',
        '[0.005s][info][gc] Using G1', 'java.lang.OutOfMemoryError: Java heap space'].join('\n'));
    const models = analyzeSegments(parsed, { pauseBudgetMs: 200 }), reviews = segmentReviews(parsed.sessions, models), excluded = excludedSignals(parsed);
    assert.deepEqual(reviews.map(r => [r.number, r.critical]), [[1, 0], [2, 3]]);
    assert.deepEqual(excluded.map(f => [f.line, f.severity, describeFinding(f).title]), [[8, 'critical', 'Out of memory reported']]);
    const [first, second] = parsed.sessions.map(s => models.get(s.id));
    const summary = captureSummary(first, parsed.warnings, reviews.slice(1));
    assert.match(summary.detail, /covers only the selected JVM segment; segment 2 also needs review/);
    assert.equal(criticalAlert(first, { others: reviews.slice(1), excluded }), 'Critical signals also in segment 2. Critical signal in a JVM segment without completed phases');
    assert.equal(criticalAlert(second), 'Out of memory reported · Allocation stall × 2');
    assert.equal(criticalAlert(first), '');
    const relocation = describeFinding({ rule: 'jvm-signal', title: 'Relocation stall', detail: '[1s][info][gc] Relocation Stall (main) 3ms' });
    assert.equal(relocation.title, 'Relocation stall');
    assert.match(relocation.detail, /separate from stop-the-world pause time/);
});
test('time labels carry rounded milliseconds into minutes and hours', () => {
    assert.equal(formatGcTime(119999.995), '00:02:00.000');
    assert.equal(formatGcTime(59999.9999), '00:01:00.000');
    assert.equal(formatGcTime(3599999.9999), '01:00:00.000');
    assert.equal(formatGcTime(86399999.9999), '1d 00:00:00.000');
    assert.equal(formatGcTime(59999.4), '59.999 s');
    assert.equal(formatGcTime(1234.5), '1.234 s');
});
