import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { buildThreadDependencyGraph } from '../../assets/javautils/tda/dependency-graph.js';
import { createContentionRule } from '../../assets/javautils/tda/lock-contention.js';
import { createLockComparison } from '../../assets/javautils/tda/lock-continuity.js';

const LOCKS = 'java.util.concurrent.locks.';
const park = (lockType, extra = {}) => ({ lockId: '0xa', lockType, kind: 'synchronizer-park', ...extra });
const parked = { javaState: 'WAITING', stackLines: ['    at jdk.internal.misc.Unsafe.park(Native Method)'] };

test('a park competes only for a lock with an owner or a known lock type', () => {
    const competes = createContentionRule([]);
    for (const type of ['ReentrantLock$NonfairSync', 'ReentrantReadWriteLock$FairSync', 'StampedLock']) {
        assert.equal(competes(parked, park(`a ${LOCKS}${type}`)), true, type);
        assert.equal(competes(parked, park(`${LOCKS}${type}`)), true, `${type} in a file dump`);
    }
    for (const type of [`${LOCKS}AbstractQueuedSynchronizer$ConditionObject`, 'java.util.concurrent.CountDownLatch$Sync',
        'java.util.concurrent.Semaphore$NonfairSync', 'java.util.concurrent.ForkJoinPool', 'java.util.concurrent.CompletableFuture$Signaller', 'example.Gate']) {
        assert.equal(competes(parked, park(`a ${type}`)), false, type);
    }
    assert.equal(competes(parked, park('a example.Gate', { ownerJvmId: '7' })), true, 'the JVM reports an owner');
    assert.equal(competes(parked, { lockId: '0xa', lockType: 'a example.Gate', kind: 'monitor-enter' }), true);
    assert.equal(competes(parked, { lockId: '0xa', lockType: 'a example.Gate', kind: 'monitor-wait' }), false);
});

test('ownership elsewhere in the snapshot identifies a custom lock', () => {
    const owns = (lockId, lockType) => createContentionRule([{ heldLocks: [{ lockId, lockType, kind: 'ownable-synchronizer' }] }]);
    assert.equal(owns('0xA', 'a example.Lock$Sync')(parked, park('a example.Lock$Sync')), true, 'this lock is owned');
    assert.equal(owns('0xb', 'a example.Lock$Sync')(parked, park('a example.Lock$Sync')), true, 'another lock of the same type is owned');
    assert.equal(owns('0xb', 'a example.Other')(parked, park('a example.Lock$Sync')), false);
});

test('parking on an object whose monitor is held is not a dependency on the holder', () => {
    const [dump] = analyzeThreadDumpData([
        'Full thread dump OpenJDK 64-Bit Server VM (27 mixed mode):', '',
        '"gate" #1 [1] prio=5 os_prio=0 cpu=1.00ms elapsed=1.00s tid=0x0000000000000001 nid=1 waiting on condition  [0x0000000000001000]',
        '   java.lang.Thread.State: WAITING (parking)', '\tat jdk.internal.misc.Unsafe.park(java.base@27/Native Method)',
        '\t- parking to wait for  <0x00000000000000a1> (a example.Gate)', '\tat java.util.concurrent.locks.LockSupport.park(java.base@27/LockSupport.java:1)',
        '\tat example.Gate.run(Gate.java:1)', '\t- locked <0x00000000000000a1> (a example.Gate)', '',
    ].join('\n')).parsedDumps;
    const graph = buildThreadDependencyGraph(dump.threads, dump.deadlocks);
    assert.deepEqual(dump.threads[0].heldLocks.map(held => held.kind), ['monitor'], 'the monitor is still held');
    assert.deepEqual(dump.contentionChains, []);
    assert.deepEqual([graph.dependencyEdges, graph.observedCycles], [[], []]);
    assert.equal(dump.threads[0].lockAssessment.tier, 'confirmed-hold');
});

const lock = (lockId, lockType = 'a java.lang.Object') => ({ lockId, lockType, kind: 'monitor' });
const compareIn = (before, after) => createLockComparison(
    before.map((locks, i) => ({ sourceKey: `p${i}`, heldLocks: locks })),
    after.map((locks, i) => ({ sourceKey: `c${i}`, previousSourceKey: `p${i}`, seriesMatchStatus: 'matched', waitingLocks: locks })),
);
const summary = result => ({ added: result.added.map(l => l.lockId), removed: result.removed.map(l => l.lockId), relocated: result.relocated.map(r => `${r.previous.lockId}>${r.current.lockId}`) });

test('a new address alone does not prove another lock', () => {
    const compare = compareIn([[lock('0x1')]], [[lock('0x2')]]);
    assert.deepEqual(summary(compare([lock('0x1')], [lock('0x2')])), { added: [], removed: [], relocated: ['0x1>0x2'] });
    assert.deepEqual(summary(compare([lock('0x1')], [lock('0x2', 'a example.Lock')])), { added: ['0x2'], removed: ['0x1'], relocated: [] });
    assert.deepEqual(summary(compare([lock('0x1')], [])), { added: [], removed: ['0x1'], relocated: [] });
    assert.deepEqual(summary(compare([lock('0x1')], [lock('0X1')])), { added: [], removed: [], relocated: [] });
});

test('a lock that another thread lists at the same address in both snapshots has not moved', () => {
    for (const unmoved of ['0x1', '0x2']) {
        const compare = compareIn([[lock('0x1')], [lock(unmoved)]], [[lock('0x2')], [lock(unmoved)]]);
        assert.deepEqual(summary(compare([lock('0x1')], [lock('0x2')])), { added: ['0x2'], removed: ['0x1'], relocated: [] });
    }
});

test('identity hashes in file dumps do not change, so a difference is another lock', () => {
    const [before, after] = [lock('java.lang.Object@1f', 'java.lang.Object'), lock('java.lang.Object@2f', 'java.lang.Object')];
    assert.deepEqual(summary(compareIn([[before]], [[after]])([before], [after])),
        { added: [after.lockId], removed: [before.lockId], relocated: [] });
});

test('idle workers are unchanged after garbage collection moved their queue lock', () => {
    const text = readFileSync(join(import.meta.dirname, 'fixtures/attribution/moved-locks.txt'), 'utf8');
    const [first, second] = analyzeThreadDumpData(text).parsedDumps;
    const worker = dump => dump.threads.find(thread => thread.threadName === 'pool-1-thread-1');
    assert.notEqual(worker(first).waitingLocks[0].lockId, worker(second).waitingLocks[0].lockId, 'the capture must contain a moved lock');
    assert.equal(second.threadChanges.changedCount, 0);
    assert.deepEqual(worker(second).snapshotChange.changes, []);
});

function pair(before, after) {
    const dump = (second, lines) => `2026-01-01 12:00:0${second}\nFull thread dump OpenJDK 64-Bit Server VM (27 mixed mode):\n\n`
        + `"worker" #1 [1] prio=5 os_prio=0 cpu=1.00ms elapsed=${10 + second}.00s tid=0x0000000000000001 nid=1 waiting on condition  [0x0000000000001000]\n`
        + `${lines.join('\n')}\n\nJNI global refs: 1, weak refs: 0\n`;
    return analyzeThreadDumpData(`${dump(0, before)}\n${dump(5, after)}`).parsedDumps[1].threads[0];
}

test('held locks report a possible move instead of a release and a new acquisition', () => {
    const holding = id => ['   java.lang.Thread.State: RUNNABLE', '\tat example.Work.run(Work.java:1)', `\t- locked <${id}> (a java.lang.Object)`];
    const thread = pair(holding('0x00000000000000a1'), holding('0x00000000000000b1'));
    assert.deepEqual(thread.snapshotChange.changes, []);
    const { status, appearedSincePrevious, noLongerObservedSincePrevious, relocatedSincePrevious } = thread.lockAssessment.transitions;
    assert.equal(status, 'compared');
    assert.deepEqual([appearedSincePrevious, noLongerObservedSincePrevious], [[], []]);
    assert.deepEqual(relocatedSincePrevious.map(({ previous, current }) => [previous.lockId, current.lockId]), [['0x00000000000000a1', '0x00000000000000b1']]);
});

test('compiling Object.wait() between two snapshots is not a lock change', () => {
    const waiting = named => ['   java.lang.Thread.State: WAITING (on object monitor)', '\tat java.lang.Object.wait0(java.base@27/Native Method)',
        `\t- waiting on ${named ? '<0x00000000000000a1> (a java.lang.Object)' : '<no object reference available>'}`,
        '\tat example.Work.run(Work.java:1)', '\t- locked <0x00000000000000a1> (a java.lang.Object)', '\t- locked <0x00000000000000b1> (a example.Outer)'];
    const thread = pair(waiting(true), waiting(false));
    assert.deepEqual(thread.snapshotChange.changes, []);
    assert.equal(thread.lockAssessment.transitions.status, 'observation-unavailable');
});

test('frames with a module prefix are recognized as JDK and generic frames', () => {
    const [dump] = analyzeThreadDumpData(['1234', '2026-01-01T00:00:00Z', '27+35', '', '#30 "worker" RUNNABLE 2026-01-01T00:00:00Z',
        '    at java.base/java.util.HashMap.get(HashMap.java:1)', '    at example.Work.run(Work.java:1)', '    at app//example.Main.run(Main.java:1)',
        '    at java.base/java.lang.Thread.run(Thread.java:1527)', ''].join('\n')).parsedDumps;
    assert.deepEqual(dump.threads[0].meaningfulFrames.map(frame => frame.split('(')[0]), ['java.base/java.util.HashMap.get', 'example.Work.run', 'app//example.Main.run']);
    assert.deepEqual(dump.threads[0].appFrames.map(frame => frame.split('(')[0]), ['example.Work.run', 'app//example.Main.run']);
});
