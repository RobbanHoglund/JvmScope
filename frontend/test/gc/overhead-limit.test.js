// From JDK 26, Parallel and G1 log one line when they give up an allocation. The
// OutOfMemoryError itself goes to the application, so that line is the only trace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeGc, parseGcLog } from '../../assets/javautils/gc/parser.js';
import { captureSummary, criticalAlert, describeFinding, placeFinding } from '../../assets/javautils/gc/presentation.js';

// Output of fixtures/overhead-limit/OverheadSample.java.source on Amazon Corretto
// 27+35 with -Xms48m -Xmx48m -XX:+UseG1GC -Xlog:gc=info:file=...:uptime,level,tags, and on
// OpenJDK 28-ea+29 with -XX:+UseParallelGC -XX:ParallelGCThreads=2 and gc+cpu=info as well.
const capture = name => readFileSync(new URL(`./fixtures/overhead-limit/${name}`, import.meta.url), 'utf8');
const critical = model => model.findings.filter(finding => finding.severity === 'critical');
const pauses = '[1.000s][info ][gc] GC(0) Pause Full (Ergonomics) 20M->19M(100M) 2.000ms\n[2.000s][info ][gc] GC(1) Pause Full (Ergonomics) 20M->19M(100M) 2.000ms\n';

for (const [file, line, startMs] of [['g1-jdk27.txt', 66, 1097], ['parallel-jdk28.txt', 108, 2388]]) {
    test(`a real capture reports the overhead limit as critical at its own line and time: ${file}`, () => {
        const captured = capture(file);
        assert.doesNotMatch(captured, /OutOfMemoryError/);
        const model = analyzeGc(parseGcLog(captured));
        const [finding, ...others] = critical(model);
        assert.deepEqual(others, []);
        assert.equal(finding.title, 'GC overhead limit reported');
        assert.equal(finding.line, line);
        assert.equal(finding.startMs, startMs);
        // An allocating thread fails here. The collection that just ended is not the event.
        assert.equal(finding.eventId, null);
        assert.equal(placeFinding(model, finding).position, 'exact');
        assert.match(describeFinding(finding).detail, /gave up an allocation.*OutOfMemoryError/);
        assert.equal(criticalAlert(model), 'GC overhead limit reported');
        assert.equal(captureSummary(model).severity, 'critical');
    });
}

for (const [name, line] of [
    ['all decorations', '[2.003s][info ][gc] GC Overhead Limit exceeded too often (5).'],
    ['no tags', '[2.003s] GC Overhead Limit exceeded too often (5).'],
    ['no decorations', 'GC Overhead Limit exceeded too often (5).'],
    ['a Compose prefix', 'app-1  | [2.003s][info ][gc] GC Overhead Limit exceeded too often (5).'],
]) {
    test(`the overhead limit is read with ${name}`, () => {
        assert.deepEqual(critical(analyzeGc(parseGcLog(pauses + line))).map(finding => finding.title), ['GC overhead limit reported']);
    });
}

for (const [name, line] of [
    // Parallel up to 29+3 prints 99-100 here whatever the real GC time is (JDK-8399636).
    ['Parallel, JDK 26 and 27', '[2.003s][debug][gc] GC Overhead Limit: GC Time 99.200000 Free Space Young 96.000000 Old 95.000000 Counter 0'],
    ['Parallel, JDK 29', '[2.003s][debug][gc] Checking GC Overhead: GC Time 99.2% Free Space 98304K (96.0%) Counter 0'],
    ['G1', '[2.003s][debug][gc] GC Overhead Limit: GC Time 12.000000 Free Space 80.000000 Counter 0'],
    ['a launch flag', 'CommandLine flags: -XX:+UseGCOverheadLimit -XX:+UseParallelGC'],
]) {
    test(`the current overhead is not a reached limit: ${name}`, () => {
        const model = analyzeGc(parseGcLog(pauses + line));
        assert.deepEqual(critical(model), []);
        assert.equal(model.findings.some(finding => finding.rule === 'jvm-signal'), false);
    });
}

test('an overhead OutOfMemoryError keeps its own name', () => {
    const model = analyzeGc(parseGcLog(`${pauses}java.lang.OutOfMemoryError: GC overhead limit exceeded`));
    assert.deepEqual(critical(model).map(finding => describeFinding(finding).title), ['Out of memory reported']);
});
