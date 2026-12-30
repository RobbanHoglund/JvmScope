// HotSpot stops application threads for GC and for other work. The expected values
// below are read from the log lines by hand or with a separate pattern, not with the parser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { analyzeGc, analyzeSegments, MAX_GC_EVENTS, parseGcLog } from '../../assets/javautils/gc/parser.js';
import { captureSummary, eventWindow, placeFinding, sampleMarks, stopsSummary } from '../../assets/javautils/gc/presentation.js';
import { describeOperation, extentOf, isGcOperation, readSafepointLine, stopMs } from '../../assets/javautils/gc/safepoint.js';

const corpus = new URL('../../../testdata/gc-logs/', import.meta.url);
const read = name => { const data = readFileSync(new URL(name, corpus)); return (name.endsWith('.gz') ? gunzipSync(data) : data).toString(); };
// Output of tools/gc-samples/SafepointSample.java on Amazon Corretto 21.0.8+9 and 27+35.
const jdk21 = readFileSync(new URL('./fixtures/safepoints/g1-jdk21.txt', import.meta.url), 'utf8');
const jdk27 = read('java27-safepoints.log');
const named = (time, name, reaching, total) => `[${time}s][info][safepoint] Safepoint "${name}", Time since last: 1000000 ns, Reaching safepoint: ${reaching * 1e6} ns, At safepoint: ${(total - reaching) * 1e6} ns, Total: ${total * 1e6} ns`;
const pause = (time, id, duration) => `[${time}s][info][gc] GC(${id}) Pause Young (Normal) (G1 Evacuation Pause) 20M->4M(100M) ${duration}ms`;
const analyze = (lines, options) => analyzeGc(parseGcLog(Array.isArray(lines) ? lines.join('\n') : lines), options);
const rules = model => model.findings.map(finding => finding.rule);

const parts = { reachingMs: null, cleanupMs: null, atMs: null, leavingMs: null, threads: null };
for (const [version, line, expected] of [
    ['8, from the OpenJDK source', '2026-10-18T04:17:55.113-0400: 1.234: Total time for which application threads were stopped: 0.0125000 seconds, Stopping threads took: 0.0005000 seconds', { operation: null, totalMs: 12.5, reachingMs: .5 }],
    ['7, from the OpenJDK source', '1.234: Total time for which application threads were stopped: 0.0125000 seconds', { operation: null, totalMs: 12.5 }],
    ['9', '[2026-10-18T04:27:19.822-0400][0.062s][info][safepoint    ] Total time for which application threads were stopped: 0.0014160 seconds, Stopping threads took: 0.0000180 seconds', { operation: null, totalMs: 1.416, reachingMs: .018 }],
    ['13', '[0.021s][info][safepoint    ] Safepoint "EnableBiasedLocking", Time since last: 12467064 ns, Reaching safepoint: 279694 ns, At safepoint: 37326 ns, Total: 317020 ns', { operation: 'EnableBiasedLocking', totalMs: .31702, reachingMs: .279694, atMs: .037326 }],
    ['17', '[0.035s][info][safepoint   ] Safepoint "G1CollectForAllocation", Time since last: 20380642 ns, Reaching safepoint: 2354 ns, Cleanup: 3895 ns, At safepoint: 862225 ns, Total: 868474 ns', { operation: 'G1CollectForAllocation', totalMs: .868474, reachingMs: .002354, cleanupMs: .003895, atMs: .862225 }],
    ['27', '[0.028s][info][safepoint   ] Safepoint "ZMarkStartYoungAndOld", Time since last: 14732078 ns, Reaching safepoint: 87727 ns, At safepoint: 27571 ns, Leaving safepoint: 10335 ns, Total: 125633 ns, Threads: 1 runnable, 10 total', { operation: 'ZMarkStartYoungAndOld', totalMs: .125633, reachingMs: .087727, atMs: .027571, leavingMs: .010335, threads: { running: 1, total: 10 } }],
]) {
    test(`the safepoint line of Java ${version} is read with every recorded part`, () => {
        const { decorations, stamps, ...stop } = readSafepointLine(line);
        for (const key of ['totalMs', 'reachingMs']) if (expected[key]) { assert.ok(Math.abs(stop[key] - expected[key]) < 1e-9, key); stop[key] = expected[key]; }
        assert.deepEqual(stop, { ...parts, ...expected });
    });
}

test('other lines that mention safepoints are not stops', () => {
    for (const line of [
        '[0.287s][info ][safepoint,stats] G1CollectForAllocation       [             12               0 ][           144700    8524100    8668800 ]               0',
        '[0.278s][debug][safepoint] Safepoint synchronization initiated',
        '[0.043s][info][safepoint    ] Leaving safepoint region',
        '[0.043s][info][safepoint    ] Application time: 0.0029728 seconds',
        'WARN the log said Safepoint "ThreadDump", Reaching safepoint: 1 ns, Total: 2 ns',
        '[1.0s][info][safepoint] Safepoint "ThreadDump", Time since last: 5 ns',
    ]) assert.equal(readSafepointLine(line), null, line);
});

const captures = readdirSync(corpus).filter(name => /^java\d+-.*\.log(\.gz)?$/.test(name) && !/^java8-|safepoints/.test(name));
test('every real capture from Java 9–27 gives one stop per line, around every GC pause', () => {
    let lines = 0, pauses = 0;
    assert.deepEqual([...new Set(captures.map(name => Number(name.match(/\d+/)[0])))].sort((a, b) => a - b), Array.from({ length: 19 }, (_, i) => i + 9));
    for (const name of captures) {
        const text = read(name), major = Number(name.match(/\d+/)[0]), expected = text.match(/Safepoint "|Total time for which application/g).length, model = analyze(text);
        assert.equal(model.stops.count, expected, name);
        assert.equal(model.stops.gc + model.stops.other + model.stops.unknown, expected, name);
        for (const event of model.events) {
            if (!stopMs(event)) continue;
            const { safepoint } = event;
            assert.ok(safepoint, `${name}: ${event.label}`);
            // Java 9 and 10 do not log the reason; every later version does.
            assert.equal(safepoint.operation === null, major < 11, name);
            if (event.kind !== 'pause') continue;
            pauses++;
            assert.equal(safepoint.gc, true, name);
            assert.ok(event.durationMs <= safepoint.totalMs + .01, name);
            assert.ok(event.startMs >= safepoint.startMs - 2.5 && event.endMs <= safepoint.endMs + 2.5, `${name} line ${event.line}`);
        }
        lines += expected;
    }
    assert.ok(lines > 9000 && pauses > 9000);
});

for (const [name, text, expected] of [
    ['21', jdk21, { count: 8, gc: 3, other: 5, longestMs: 600.9543, longestReachingMs: 578.6862, slow: [9, 11], gcPause: 22.186, stop: 600.9543 }],
    ['27', jdk27, { count: 6, gc: 2, other: 4, longestMs: 773.273, longestReachingMs: 760.1843, slow: [6, 8], gcPause: 29.1, stop: 707.4988 }],
]) {
    test(`a real JDK ${name} capture shows slow stops that its short GC pauses hide`, () => {
        const model = analyze(text), { stops } = model;
        for (const key of ['count', 'gc', 'other', 'longestMs', 'longestReachingMs']) assert.equal(stops[key], expected[key], key);
        assert.equal(stops.unknown, 0);
        const totals = [...text.matchAll(/Total: (\d+) ns/g)].reduce((sum, match) => sum + Number(match[1]), 0) / 1e6;
        assert.ok(Math.abs(stops.totalMs - totals) < 1e-6);
        assert.ok(model.stats.maxPauseMs < 40);
        assert.match(captureSummary(model).headline, /recorded pauses are within your 200 ms budget, but 2 JVM stops exceed it\.$/);
        const slow = model.findings.filter(finding => finding.rule === 'time-to-safepoint');
        assert.deepEqual(slow.map(finding => finding.line), expected.slow);
        // One delays a thread dump. The other delays a GC, and keeps that pause as its event.
        const [dump, gc] = slow.map(finding => model.events.find(event => event.id === finding.eventId));
        assert.deepEqual([dump.kind, dump.label], ['safepoint', 'ThreadDump']);
        assert.deepEqual([gc.kind, gc.durationMs, gc.safepoint.totalMs], ['pause', expected.gcPause, expected.stop]);
        // The marked place covers the whole stop, which began long before the pause.
        const place = placeFinding(model, slow[1]);
        assert.ok(gc.startMs - place.from > 500);
        assert.equal(slow[1].startMs, place.from);
        const [from, to] = eventWindow(model.events, gc, model.start, model.end);
        assert.ok(from <= place.from && to >= place.to);
        // A heap dump that begins with a GC is its own stop, not only that GC pause.
        const heapDump = model.events.find(event => event.label === 'HeapDumper'), inside = model.events.find(event => /Heap Dump Initiated/.test(event.label));
        assert.equal(inside.safepoint, heapDump.safepoint);
        assert.ok(heapDump.durationMs > inside.durationMs * 2);
        assert.deepEqual([stopMs(inside), ...extentOf(inside)], [inside.durationMs, inside.startMs, inside.endMs]);
        assert.equal(stops.operations.find(group => group.operation === 'HeapDumper').eventId, heapDump.id);
    });
}

test('stops are grouped by reason, longest total first, and point to their longest stop', () => {
    const model = analyze([pause(1, 0, 4), named('1.000', 'G1CollectForAllocation', 1, 6), named('2.000', 'ThreadDump', 1, 3), named('3.000', 'ThreadDump', 2, 9), named('4.000', 'SomethingNew', 0, 1)]);
    assert.deepEqual(model.stops.operations.map(({ operation, gc, count, totalMs, longestMs, longestReachingMs, eventId }) => [operation, gc, count, totalMs, longestMs, longestReachingMs, model.events.find(event => event.id === eventId).label.slice(0, 10)]), [
        ['ThreadDump', false, 2, 12, 9, 2, 'ThreadDump'], ['G1CollectForAllocation', true, 1, 6, 6, 1, 'Pause Youn'], ['SomethingNew', false, 1, 1, 1, 0, 'SomethingN']]);
    assert.equal(stopsSummary(model.stops, value => `${value} ms`), `4 JVM stops · 3 for other work than GC · 19 ms stopped in total (${(19 / (4000 - model.start) * 100).toFixed(2)}%) · longest time to reach a safepoint 2 ms`);
    assert.match(describeOperation({ operation: 'SomethingNew', gc: false }), /gives only this name/);
});

test('Java 8 stops use the application-stopped lines and never invent a reason', () => {
    // Constructed from runtimeService.cpp in OpenJDK 8; no real Java 8 capture has these lines.
    const model = analyze(['1.000: [GC (Allocation Failure) [PSYoungGen: 8192K->468K(9216K)] 8192K->468K(31680K), 0.0100000 secs] [Times: user=0.00 sys=0.00, real=0.01 secs] ',
        '1.010: Total time for which application threads were stopped: 0.0102000 seconds, Stopping threads took: 0.0000300 seconds',
        '2.500: Total time for which application threads were stopped: 0.4000000 seconds, Stopping threads took: 0.0010000 seconds']);
    assert.deepEqual(model.events.map(event => [event.kind, event.label.slice(0, 7), event.safepoint.line, event.safepoint.gc]), [['pause', 'GC (All', 2, true], ['safepoint', 'Reason ', 3, null]]);
    assert.deepEqual([model.stops.gc, model.stops.other, model.stops.unknown], [1, 0, 1]);
    assert.equal(model.events[1].startMs, 2100);
    assert.deepEqual(rules(model), ['safepoint-budget']);
    assert.match(stopsSummary(model.stops, String), /1 without a logged reason/);
});

test('the budget applies to the whole stop, once, and only above the limit', () => {
    const at = (duration, reaching, total) => rules(analyze([pause(1, 0, duration), named('1.001', 'G1CollectForAllocation', reaching, total)], { pauseBudgetMs: 100 }));
    assert.deepEqual(at(50, 50, 100), []);
    assert.deepEqual(at(50, 100, 160), ['safepoint-budget']);
    assert.deepEqual(at(50, 101, 160), ['time-to-safepoint']);
    // The pause itself explains this stop. A second marker would repeat it.
    assert.deepEqual(at(150, 1, 152), ['pause-budget']);
    assert.deepEqual(at(150, 101, 252).sort(), ['pause-budget', 'time-to-safepoint']);
    // One stop with two markers is still one stop in the headline.
    assert.equal(captureSummary(analyze([pause(1, 0, 150), named('1.001', 'G1CollectForAllocation', 101, 252)], { pauseBudgetMs: 100 })).headline, '1 recorded pause exceeds your 100 ms budget.');
    const heapDump = analyze([pause(1, 0, 150), named('2.000', 'HeapDumper', 1, 1200)], { pauseBudgetMs: 100 });
    assert.deepEqual(rules(heapDump).sort(), ['pause-budget', 'safepoint-budget']);
    assert.equal(captureSummary(heapDump).headline, '1 recorded pause exceeds your 100 ms budget. 1 more JVM stop exceeds it too.');
});

test('a log with only safepoint lines is accepted, and names GC stops from the operation', () => {
    const model = analyze([named('1.000', 'G1CollectForAllocation', 1, 6), named('2.000', 'PrintThreads', 1, 300)]);
    assert.deepEqual(model.events.map(event => event.kind), ['safepoint', 'safepoint']);
    assert.deepEqual([model.stops.gc, model.stops.other], [1, 1]);
    assert.equal(captureSummary(model).headline, 'No GC pauses recorded. 1 of 2 JVM stops exceeds your 200 ms budget.');
    assert.equal(captureSummary(analyze(named('1.000', 'PrintThreads', 1, 3))).headline, 'No GC pauses recorded. The recorded JVM stop is within your 200 ms budget.');
});

test('a log without safepoint lines reports no stop summary', () => {
    const model = analyze(pause(1, 0, 4));
    assert.equal(model.stops, null);
    assert.equal(model.events[0].safepoint, undefined);
});

test('names separate GC work from other work', () => {
    for (const name of ['G1CollectForAllocation', 'G1PauseRemark', 'ParallelGCFailedAllocation', 'ParallelCollectForAllocation', 'SerialGCCollect', 'GenCollectFull', 'CMS_Final_Remark', 'CGC_Operation', 'CollectForMetadataAllocation', 'ShenandoahInitMark', 'XMarkStart', 'ZRelocateStartOld']) assert.equal(isGcOperation(name), true, name);
    for (const name of ['PrintThreads', 'ThreadDump', 'FindDeadlocks', 'HeapDumper', 'GC_HeapInspection', 'RevokeBias', 'ICBufferFull', 'ZombieAll', 'Cleanup', 'Exit', 'ClassLoaderStatsOperation']) assert.equal(isGcOperation(name), false, name);
});

test('a stop belongs to its own JVM segment and to no pause of another', () => {
    const parsed = parseGcLog(['[0.005s][info][gc] Using G1', pause('9.000', 0, 5), '[0.005s][info][gc] Using G1', named('0.100', 'ThreadDump', 1, 50), pause('1.000', 0, 5), named('1.001', 'G1CollectForAllocation', 1, 7)].join('\n'));
    const [first, second] = analyzeSegments(parsed).values();
    assert.equal(first.stops, null);
    assert.deepEqual([second.stops.count, second.stops.other], [2, 1]);
});

test('a pause longer than the stop, or far from it, is not matched', () => {
    const longer = analyze([pause(1, 0, 50), named('1.001', 'ThreadDump', 1, 3)]), far = analyze([pause(1, 0, 2), named('9.000', 'G1CollectForAllocation', 1, 3)]);
    assert.equal(longer.events[0].safepoint, undefined);
    assert.equal(far.events[0].safepoint, undefined);
    assert.equal(far.stops.count, 1);
});

test('a heap dump that is hardly longer than the GC pause inside it still points to the dump', () => {
    // The two lines are rounded differently, so the pause can even look a little longer.
    const model = analyze([pause('1.000', 0, 5.005), named('1.000', 'HeapDumper', 0, 5)]);
    assert.equal(model.events[model.stops.operations[0].eventId].kind, 'safepoint');
});

test('a collection signal is never placed at a stop for other work', () => {
    const model = analyze([pause('1.000', 0, 5), named('5.000', 'ThreadDump', 1, 3), '[5.000s][info][gc] To-space exhausted']);
    assert.equal(model.findings.find(finding => finding.rule === 'jvm-signal').eventId, null);
});

test('container prefixes, CRLF and missing timestamps keep the stop', () => {
    const model = analyze(`app-1  | ${pause(1, 0, 4)}\r\napp-1  | ${named('1.001', 'G1CollectForAllocation', 1, 6)}\r\n`);
    assert.equal(model.events[0].safepoint.totalMs, 6);
    const untimed = analyze(['GC(0) Pause Young (Normal) 20M->4M(32M) 2ms', 'Safepoint "ThreadDump", Reaching safepoint: 1000000 ns, At safepoint: 2000000 ns, Total: 3000000 ns']);
    assert.deepEqual(untimed.events.map(event => event.startMs), [null, null]);
    assert.equal(untimed.stops.share, null);
});

test('many stops for other work never push GC events out of a long capture', () => {
    const stop = '[1.000s][info][safepoint] Safepoint "ThreadDump", Reaching safepoint: 1 ns, Total: 2 ns\n';
    const parsed = parseGcLog(stop.repeat(MAX_GC_EVENTS + 1) + pause('1.000', 0, 5));
    assert.equal(parsed.events.length, MAX_GC_EVENTS + 1);
    assert.equal(parsed.events.at(-1).kind, 'pause');
    assert.ok(parsed.warnings.some(warning => /Safepoint limit reached/.test(warning)));
});

test('a dense chart keeps the longest stop, not only the longest GC pause', () => {
    const model = analyze([pause('1.000', 0, 9), named('1.000', 'G1CollectForAllocation', .5, 9.5), pause('2.000', 1, 5), named('2.000', 'G1CollectForAllocation', 900, 905)]);
    const [mark, ...rest] = sampleMarks(model.events, () => 0, { reviewed: new Map(), selected: null });
    assert.equal(rest.length, 0);
    assert.equal(mark.gcId, 1);
    assert.deepEqual(extentOf(mark), [1095, 2000]);
    // Log clocks have millisecond steps. A stop only slightly longer than its pause looks the same.
    assert.deepEqual(extentOf(model.events[0]), [991, 1000]);
});
