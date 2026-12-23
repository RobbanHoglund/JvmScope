import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eventWindow, captureSummary, criticalAlert, panWindow, describeFinding, excludedSignals, sampleHeap, sampleMarks, segmentReviews } from '../../assets/javautils/gc/presentation.js';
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
});
test('time labels carry rounded milliseconds into minutes and hours', () => {
    assert.equal(formatGcTime(119999.995), '00:02:00.000');
    assert.equal(formatGcTime(59999.9999), '00:01:00.000');
    assert.equal(formatGcTime(3599999.9999), '01:00:00.000');
    assert.equal(formatGcTime(86399999.9999), '1d 00:00:00.000');
    assert.equal(formatGcTime(59999.4), '59.999 s');
    assert.equal(formatGcTime(1234.5), '1.234 s');
});
