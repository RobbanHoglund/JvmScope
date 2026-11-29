import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { analyzeThreadDump, parseThreadDump } from '../../assets/javautils/tda/parser.js';
import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { buildThreadDependencyGraph } from '../../assets/javautils/tda/dependency-graph.js';
import { buildThreadDetailsViewModel } from '../../assets/javautils/tda/thread-modal.js';

const time = '2026-11-29T12:00:00.001Z';
const object = 'java.lang.Thread@222b';
const joiner = { tid: 1, name: 'main', state: 'WAITING', waitingOn: object,
    threadObj: 'java.lang.Thread@111a', time,
    stack: ['java.base@28/java.lang.Object.wait0(Native Method)', 'java.base/java.lang.Object.wait(Unknown Source)',
        'java.base/java.lang.Thread.join(Unknown Source)', 'demo.Payment.main(Payment.java:12)'] };
const target = { tid: 23, name: 'payment-worker', state: 'RUNNABLE', threadObj: object, time,
    stack: ['demo.Payment.run(Payment.java:24)'] };
const json = records => JSON.stringify({ threadDump: {
    formatVersion: 2, processId: 4414, runtimeVersion: '28-ea+26', time,
    threadContainers: [{ container: '<root>', threads: records, threadCount: records.length }],
} });
const model = records => {
    const threads = parseThreadDump(json(records));
    return { threads, graph: buildThreadDependencyGraph(threads) };
};

test('synthetic text example maps the exact two-hop chain, not a same-named thread or Object.wait', () => {
    const input = readFileSync(new URL('../../../testdata/thread-dumps/jdk28-thread-join.txt', import.meta.url), 'utf8');
    const result = analyzeThreadDumpData(input);
    assert.equal(result.parserResult.status, 'success');
    const threads = result.parsedDumps[0].threads;
    assert.equal(threads.length, 5);
    const graph = buildThreadDependencyGraph(threads);
    assert.deepEqual(graph.dependencyEdges.map(e => [e.source, e.target, e.waitKinds]), [
        ['thread:snapshot:0:jvm:1', 'thread:snapshot:0:jvm:23', ['thread-join']],
        ['thread:snapshot:0:jvm:23', 'thread:snapshot:0:jvm:25', ['thread-join']],
    ]);
    assert.equal(graph.metrics.maxDependencyDepth, 3);
    assert.equal(graph.metrics.threadJoinCount, 2);
    assert.equal(graph.metrics.unresolvedThreadJoinCount, 0);
    assert.equal(graph.metrics.confirmedDeadlockCycleCount, 0);
    assert.equal(graph.resourceEdges.filter(e => e.joinEvidence).length, 2);
    assert.equal(graph.resourceEdges.filter(e => e.type === 'hold').length, 0);
    assert.equal(graph.metrics.awaitRelationCount, 1);
    assert.ok(threads.every(t => !t.isDeadlocked));
    assert.match(buildThreadDetailsViewModel(threads[0]).summaryMeta.find(f => f.label === 'Thread.join()').value, /#23/);
});

test('JSON joins resolve platform and virtual targets, and retain timeout and original waiting object', () => {
    for (const virtual of [false, true]) {
        const obj = virtual ? 'java.lang.VirtualThread@222b' : object;
        const { threads, graph } = model([
            { ...joiner, virtual: true, threadObj: 'java.lang.VirtualThread@111a', state: 'TIMED_WAITING', waitingOn: obj },
            { ...target, virtual, threadObj: obj },
            { ...target, tid: 24, threadObj: 'java.lang.Thread@444d' },
        ]);
        assert.equal(threads[0].threadJoin.status, 'resolved');
        assert.equal(threads[0].threadJoin.targetObject, obj);
        assert.equal(threads[0].threadJoin.timed, true);
        assert.equal(threads[0].threadJoin.targetSourceKey, threads[1].sourceKey);
        assert.equal(graph.dependencyEdges.length, 1);
        assert.equal(graph.dependencyEdges[0].joinEvidence.targetJvmId, 23);
        assert.equal(graph.dependencyEdges[0].confirmedDeadlock, false);
        assert.equal(graph.dependencyEdges[0].locks.length, 0);
    }
});

test('missing, colliding and duplicate target IDs do not fabricate dependencies', () => {
    for (const [records, reason] of [
        [[joiner], 'target-not-observed'],
        [[{ ...joiner, waitingOn: undefined }, target], 'missing-waiting-object'],
        [[joiner, target, { ...target, tid: 24 }], 'identity-collision'],
        [[joiner, target, { ...target, threadObj: 'java.lang.Thread@444d' }], 'duplicate-thread-id'],
        [[joiner, { ...target, threadObj: undefined }], 'target-not-observed'],
    ]) {
        const { threads, graph } = model(records);
        assert.equal(threads[0].threadJoin.reason, reason);
        assert.equal(threads[0].threadJoin.targetSourceKey, null);
        assert.equal(graph.dependencyEdges.length, 0);
        assert.equal(graph.metrics.unresolvedThreadJoinCount, 1);
    }
});

test('ordinary monitor wait, application frame between wait and join, or blocked state is not Thread.join evidence', () => {
    for (const row of [
        { ...joiner, stack: joiner.stack.slice(0, 2).concat('demo.Other.waitForSignal(Other.java:7)') },
        { ...joiner, stack: joiner.stack.slice(0, 2).concat('demo.Other.waitForSignal(Other.java:7)', ...joiner.stack.slice(2)) },
        { ...joiner, state: 'BLOCKED', blockedOn: object },
        { ...joiner, stack: ['java.lang.Thread.join(Unknown Source)'] },
    ]) {
        const { threads, graph } = model([row, target]);
        assert.equal(threads[0].threadJoin, null);
        assert.equal(graph.dependencyEdges.length, 0);
    }
});

test('self join and mutual joins are observed cycles, never JVM-confirmed deadlocks', () => {
    const self = model([{ ...joiner, waitingOn: joiner.threadObj }]);
    const pair = model([joiner, { ...target, state: 'TIMED_WAITING', waitingOn: joiner.threadObj, stack: joiner.stack }]);
    for (const { graph } of [self, pair]) {
        assert.equal(graph.metrics.observedDependencyCycleCount, 1);
        assert.equal(graph.metrics.confirmedDeadlockCycleCount, 0);
        assert.ok(graph.dependencyEdges.every(e => e.observedCycle && !e.confirmedDeadlock));
    }
});

test('invalid file CPU values keep the thread, flag partial input and never attribute CPU to virtual threads', () => {
    for (const [virtual, cpu] of [[true, '42'], [false, '-2'], [false, '9223372036854775808'], [false, 'NaN'], [false, '1.5'], [false, ''], [false, '+1'], [false, '1e3']]) {
        const type = virtual ? ' virtual <java.lang.VirtualThread@222b>' : ' <java.lang.Thread@222b>';
        const result = analyzeThreadDump('#23 "worker"' + type + ' RUNNABLE cpuTime=' + cpu + ' ' + time);
        assert.equal(result.status, 'partial');
        assert.equal(result.snapshots[0].parsedThreads[0].cpuTimeNs, null);
    }
    const result = analyzeThreadDump(json([{ ...target, virtual: true, threadObj: 'java.lang.VirtualThread@222b', cpuTime: 42 }]));
    assert.equal(result.status, 'partial');
    assert.equal(result.snapshots[0].parsedThreads[0].cpuMs, null);
});

test('malformed CPU tokens retain raw thread, exact identity, stack and both join links', () => {
    const original = readFileSync(new URL('../../../testdata/thread-dumps/jdk28-thread-join.txt', import.meta.url), 'utf8');
    for (const [cpu, expectedStatus, expectedCounter] of [
        ['NaN', 'partial', null], ['1.5', 'partial', null], ['', 'partial', null],
        ['-2', 'partial', null], ['9223372036854775808', 'partial', null],
        ['0', 'success', '0'], ['-1', 'success', null], ['9223372036854775807', 'success', '9223372036854775807'],
    ]) {
        const raw = original.replace('cpuTime=12000000', 'cpuTime=' + cpu);
        const result = analyzeThreadDump(raw);
        assert.equal(result.status, expectedStatus, cpu);
        const threads = result.snapshots[0].parsedThreads;
        assert.equal(threads.length, 5, cpu);
        const main = threads.find(t => t.jvmId === 1);
        assert.equal(main.cpuTimeNs, expectedCounter, cpu);
        assert.equal(main.threadObj, 'java.lang.Thread@111a');
        assert.ok(main.rawHeaderLine.includes('cpuTime=' + cpu + ' '));
        assert.match(main.stackLines.join('\n'), /java\.lang\.Thread\.join/);
        assert.equal(main.threadJoin.targetJvmId, 23);
        assert.equal(buildThreadDependencyGraph(threads).metrics.threadJoinCount, 2, cpu);
    }
});
