// Who holds, waits for or burns something, checked against real JVM captures.
// The programs in fixtures/attribution/*.java.source define the expected roles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { buildThreadDependencyGraph } from '../../assets/javautils/tda/dependency-graph.js';
import { describeLockCoverage } from '../../assets/javautils/tda/lock-coverage.js';
import { parseThreadDump } from '../../assets/javautils/tda/parser.js';
import { buildRawDumpModel, filterRawDumpThreadBlocks } from '../../assets/javautils/tda/raw-dump-model.js';

const capture = name => readFileSync(join(import.meta.dirname, 'fixtures/attribution', name), 'utf8');
const analyze = text => analyzeThreadDumpData(text).parsedDumps;
const named = (dump, name) => dump.threads.find(thread => thread.threadName === name);
const kinds = thread => thread.waitingLocks.map(lock => [lock.kind, lock.lockId]);

for (const file of ['compiled-object-wait-jdk21.txt', 'compiled-object-wait-jdk27.txt', 'compiled-object-wait-file-jdk27.txt']) {
    test(`a compiled Object.wait() releases its monitor even though the dump lists it as locked: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const waiter = named(dump, 'hot-waiter'), owner = named(dump, 'real-owner'), blocked = named(dump, 'blocked');
        const lockId = blocked.waitingToLock.lockId;
        assert.match(waiter.rawBlock.join('\n'), new RegExp(`- locked <${lockId.replace('.', '\\.')}`), 'the capture must contain the misleading line');
        assert.deepEqual(waiter.heldLocks, []);
        assert.deepEqual(kinds(waiter), [['monitor-wait', lockId]]);
        assert.equal(waiter.waitingToLock, null);
        assert.deepEqual(owner.heldLocks.map(lock => lock.lockId), [lockId]);
        assert.deepEqual(blocked.waitingOnThreadNames, ['real-owner']);

        const graph = buildThreadDependencyGraph(dump.threads, dump.deadlocks);
        assert.deepEqual(graph.dependencyEdges.map(edge => [edge.source, edge.target, edge.ambiguousOwner]),
            [[`thread:${blocked.sourceKey}`, `thread:${owner.sourceKey}`, false]]);

        const model = buildRawDumpModel({ rawText: dump.rawText, threads: dump.threads });
        assert.deepEqual(model.lockIndex.get(lockId.toLowerCase()).owners.map(thread => thread.threadName), ['real-owner']);
        assert.deepEqual(model.lockIndex.get(lockId.toLowerCase()).notificationWaiters.map(thread => thread.threadName), ['hot-waiter']);
        assert.deepEqual(filterRawDumpThreadBlocks(model, 'holders').map(block => block.thread.threadName), ['real-owner']);
    });

    test(`nested monitors stay unresolved when the released one is not named: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const waiter = named(dump, 'hot-nested'), blocked = named(dump, 'blocked-inner');
        assert.deepEqual(waiter.heldLocks, []);
        assert.deepEqual(waiter.waitingLocks, []);
        assert.equal(waiter.unresolvedReleasedMonitors.length, 2);
        for (const { lockId } of waiter.unresolvedReleasedMonitors) assert.ok(describeLockCoverage(waiter).includes(lockId));
        assert.match(describeLockCoverage(waiter), /does not say which/);
        assert.deepEqual(blocked.waitingOnThreadNames, []);
        assert.equal(blocked.lockAssessment.observedContentions[0].ownerResolution, 'owner-not-observed');
        assert.deepEqual(waiter.lockAssessment.likelyBlockers, []);
    });
}

test('a notified thread in a compiled Object.wait() competes for the monitor it released', () => {
    const [thread] = parseThreadDump([
        '"notified" #1 [1] prio=5 os_prio=0 cpu=1ms elapsed=2s tid=0x1 nid=1 waiting for monitor entry [0x1000]',
        '   java.lang.Thread.State: BLOCKED (on object monitor)',
        '\tat java.lang.Object.wait0(java.base@27/Native Method)',
        '\t- waiting on <no object reference available>',
        '\tat example.Work.await(Work.java:10)',
        '\t- locked <0xa> (a java.lang.Object)',
    ].join('\n'));
    assert.deepEqual(thread.heldLocks, []);
    assert.deepEqual(kinds(thread), [['monitor-enter', '0xa']]);
    assert.equal(thread.waitingToLock.lockId, '0xa');
});

test('only a thread that is inside Object.wait() loses its listed monitors', () => {
    for (const [state, frame] of [['RUNNABLE', 'java.lang.Object.wait0(Native Method)'], ['WAITING (parking)', 'jdk.internal.misc.Unsafe.park(Native Method)'],
        ['WAITING (on object monitor)', 'example.Object.wait(Object.java:1)']]) {
        const [thread] = parseThreadDump([
            '"holder" #1 [1] prio=5 os_prio=0 cpu=1ms elapsed=2s tid=0x1 nid=1 runnable [0x1000]',
            `   java.lang.Thread.State: ${state}`, `\tat ${frame}`, '\t- locked <0xa> (a java.lang.Object)',
        ].join('\n'));
        assert.deepEqual(thread.heldLocks.map(lock => lock.lockId), ['0xa'], `${state} ${frame}`);
        assert.deepEqual(thread.unresolvedReleasedMonitors, []);
    }
});

test('idle pool workers are not lock contention, and a Windows selector is an event loop', () => {
    const [dump] = analyze(capture('idle-pools-and-selector-jdk27.txt'));
    const workers = dump.threads.filter(thread => thread.threadName.startsWith('pool-'));
    assert.equal(workers.length, 4);
    for (const worker of workers) {
        assert.equal(worker.waitingLocks[0].kind, 'synchronizer-park');
        assert.equal(worker.lockAssessment.tier, 'none', worker.threadName);
        assert.equal(worker.lockAssessment.severity, 'info');
    }
    assert.deepEqual(dump.contentionChains, []);
    assert.equal(named(dump, 'selector-thread').scenarioKey, 'selector-event-loop');

    const graph = buildThreadDependencyGraph(dump.threads, dump.deadlocks);
    assert.equal(graph.metrics.contendedLockCount, 0);
    assert.equal(graph.metrics.unresolvedWaitCount, 0);
    const pools = graph.lockNodes.filter(node => node.lockType.includes('ConditionObject') || node.lockType.includes('SynchronousQueue'));
    assert.equal(pools.flatMap(node => node.awaiterIds).length, 4, 'the waits stay available as notifications');

    const raw = buildRawDumpModel({ rawText: dump.rawText, threads: dump.threads });
    assert.equal(raw.counts.problems, 0);
    assert.equal(raw.counts.contendedWaiters, 0);
    assert.equal(raw.counts.unresolved, 0);
    const listed = filter => filterRawDumpThreadBlocks(raw, filter).filter(block => workers.includes(block.thread)).length;
    assert.equal(listed('synchronizerWait'), 4);
    assert.equal(listed('notificationWait'), 4);
});

test('a park stays contention when it acquires a lock or the JVM reports an owner', () => {
    const park = (type, frames, owner = '') => parseThreadDump([
        '#1 "waiter" WAITING 2026-01-01T00:00:00Z',
        '    at java.base/jdk.internal.misc.Unsafe.park(Native Method)',
        `    - parking to wait for <${type}@a1>${owner}`, ...frames.map(frame => `    at ${frame}`),
    ].join('\n'));
    const tier = threads => analyzeThreadDumpData(threads[0].rawBlock.join('\n')).parsedDumps[0].threads[0].lockAssessment.tier;
    assert.equal(tier(park('java.util.concurrent.locks.ReentrantLock$NonfairSync', ['java.base/java.util.concurrent.locks.ReentrantLock.lock(ReentrantLock.java:1)'])), 'contention');
    assert.equal(tier(park('example.CustomLock$Sync', ['example.CustomLock.lock(CustomLock.java:1)'], ', owner #7')), 'contention');
    assert.equal(tier(park('example.Gate$Sync', ['example.Gate.await(Gate.java:1)'])), 'none');
});

for (const [file, pattern, count] of [['zgc-jdk27.txt', /^Z(?:Worker|Driver)/, 8], ['shenandoah-jdk21.txt', /^Shenandoah/, 3]]) {
    test(`garbage collector threads are never reported as hot application threads: ${file}`, () => {
        const dump = analyze(capture(file)).at(-1);
        const collectors = dump.threads.filter(thread => pattern.test(thread.threadName));
        assert.equal(collectors.length, count);
        assert.ok(collectors.some(thread => thread.cpuRatePercent > 10), 'the capture must contain a busy collector thread');
        for (const thread of collectors) {
            assert.equal(thread.scenarioKey, 'jvm-internal', thread.threadName);
            assert.deepEqual(thread.findings, []);
        }
        const hot = dump.smartAnalysis.findings.find(finding => finding.id === 'cpu-hot');
        assert.deepEqual(hot.threads.map(thread => thread.name).sort(), ['allocator-0', 'allocator-1', 'allocator-2']);
    });
}

test('a pruned Java thread without an id is not mistaken for a native VM thread', () => {
    const [dump] = analyze('Full thread dump Java HotSpot(TM) 64-Bit Server VM (24.80-b11 mixed mode):\n\n"worker" prio=10 tid=0x1 nid=0x1 waiting on condition [0x1000]\n');
    assert.notEqual(dump.threads[0].scenarioKey, 'jvm-internal');
});
