// After Object.wait(), a thread is BLOCKED until it re-enters its monitor. File
// dumps leave that monitor out, so it must read as unknown and never as absent.
// fixtures/notified-waiters/ReenterSample.java.source defines the expected roles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { formatLockCount } from '../../assets/javautils/tda/dependency-graph-view.js';
import { buildThreadDependencyGraph } from '../../assets/javautils/tda/dependency-graph.js';
import { listsReleasedMonitor } from '../../assets/javautils/tda/dump-to-file.js';
import { describeLockCoverage } from '../../assets/javautils/tda/lock-coverage.js';
import { buildRawDumpModel } from '../../assets/javautils/tda/raw-dump-model.js';
import { analyzeSnapshotProblems } from '../../assets/javautils/tda/smart-analysis.js';
import { buildThreadDetailsViewModel } from '../../assets/javautils/tda/thread-modal.js';

const capture = name => readFileSync(join(import.meta.dirname, 'fixtures/notified-waiters', name), 'utf8').replaceAll('\r\n', '\n');
const analyze = text => analyzeThreadDumpData(text).parsedDumps;
const named = (dump, name) => dump.threads.find(thread => thread.threadName === name);
const ids = locks => locks.map(lock => lock.lockId);
const problem = dump => analyzeSnapshotProblems({ snapshot: dump }).findings.find(finding => finding.id === 'unnamed-monitor-contention');

const JDK27 = capture('file-jdk27.txt');
const INNER = 'java.lang.Object@11ef5a37', OUTER = 'java.lang.Object@2f2c9b19', SINGLE = 'java.lang.Object@456de924';
// What 28+18 and later write for the same threads: the released monitor is gone, the outer one stays.
const withoutReleased = version => {
    const [main, ...waiters] = JDK27.replace('27+35-FR', version).split(/\n(?=#2\d ")/);
    return [main, ...waiters.map(block => block.replace(`    - locked <${INNER}>\n`, '').replace(`    - locked <${SINGLE}>\n`, ''))].join('\n');
};

for (const file of ['file-jdk25.txt', 'file-jdk27.txt', 'file-jdk27.json']) {
    test(`a single listed monitor is the one a notified thread re-enters: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const thread = named(dump, 'reenter-single');
        assert.equal(thread.javaState, 'BLOCKED');
        assert.equal(thread.blockerMissing, false);
        assert.equal(thread.waitingToLock.inferredFromWait, true);
        assert.deepEqual(thread.heldLocks, []);
        assert.deepEqual(thread.waitingOnThreadNames, ['main']);
        assert.equal(thread.scenarioKey, 'monitor-contention');
    });

    test(`nested monitors leave the blocker unknown: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const thread = named(dump, 'reenter-nested');
        assert.equal(thread.blockerMissing, true);
        assert.equal(thread.waitingToLock, null);
        assert.deepEqual(thread.heldLocks, []);
        assert.equal(thread.unresolvedReleasedMonitors.length, 2);
        assert.match(describeLockCoverage(thread), /BLOCKED on a monitor that the dump does not name.*released one of.*Monitor details incomplete/);
        assert.equal(thread.scenarioKey, 'unnamed-monitor-contention');
        assert.equal(thread.scenarioEvidence.level, 'fact');
        assert.deepEqual(problem(dump).threads.map(({ name }) => name), ['reenter-nested']);
        assert.equal(analyzeSnapshotProblems({ snapshot: dump }).findings[0].id, 'observed-lock-contention');
    });
}

test('Thread.print names the monitor of the same threads', () => {
    const [dump] = analyze(capture('print-jdk27.txt'));
    for (const name of ['reenter-single', 'reenter-nested']) {
        const thread = named(dump, name);
        assert.equal(thread.blockerMissing, false);
        assert.deepEqual(thread.waitingOnThreadNames, ['main']);
        assert.match(describeLockCoverage(thread), /Monitor details available/);
    }
    assert.equal(named(dump, 'reenter-nested').heldLocks.length, 1);
    assert.equal(problem(dump), undefined);
});

for (const version of ['28-beta+26-ea', '28+36', '29-ea+3-123']) {
    test(`an outer monitor is held, not waited for, when the released one is not listed: ${version}`, () => {
        const [dump] = analyze(withoutReleased(version));
        const nested = named(dump, 'reenter-nested'), single = named(dump, 'reenter-single');
        assert.deepEqual(ids(nested.heldLocks), [OUTER]);
        assert.deepEqual(nested.waitingLocks, []);
        assert.deepEqual(nested.unresolvedReleasedMonitors, []);
        assert.deepEqual(single.heldLocks, []);
        for (const thread of [nested, single]) {
            assert.equal(thread.blockerMissing, true);
            assert.deepEqual(thread.waitingOnThreadNames, []);
        }
        assert.equal(problem(dump).threads.length, 2);
        assert.match(problem(dump).summary, /unknown, not absent/);
    });
}

test('an excerpt without a runtime version claims neither a hold nor a wait', () => {
    const excerpt = JDK27.slice(JDK27.indexOf('#25 '));
    const [dump] = analyze(excerpt);
    const single = named(dump, 'reenter-single'), nested = named(dump, 'reenter-nested');
    for (const thread of [single, nested]) {
        assert.equal(thread.blockerMissing, true);
        assert.deepEqual(thread.heldLocks, []);
        assert.deepEqual(thread.waitingLocks, []);
    }
    assert.match(describeLockCoverage(single), new RegExp(`may have released ${SINGLE.replaceAll('.', '\\.')}, so it is not counted as held`));
    assert.match(describeLockCoverage(nested), /may have released one of/);
});

test('a fixed JDK that names the monitor reports ordinary contention', () => {
    const json = JSON.parse(capture('file-jdk27.json'));
    json.threadDump.runtimeVersion = '29-ea+9-500';
    const thread = json.threadDump.threadContainers[0].threads.find(({ name }) => name === 'reenter-nested');
    thread.blockedOn = INNER;
    thread.monitorsOwned[0].locks = [OUTER];
    const [dump] = analyze(JSON.stringify(json, null, 2));
    const nested = named(dump, 'reenter-nested');
    assert.equal(nested.blockerMissing, false);
    assert.deepEqual(ids(nested.heldLocks), [OUTER]);
    assert.deepEqual(nested.waitingOnThreadNames, ['main']);
    assert.equal(nested.scenarioKey, 'monitor-contention');
});

test('a monitor that is no longer named is not reported as a finished wait', () => {
    const fixed = withoutReleased('29-ea+9-500')
        .replace('    at ReenterSample.waitOn(ReenterSample.java:11)', `    - waiting to lock <${SINGLE}>\n$&`);
    const unnamed = withoutReleased('29-ea+9-500').replace('27.905492900Z', '29.905492900Z');
    const [first, second] = analyze(`${fixed}\n${unnamed}`);
    assert.deepEqual(ids(named(first, 'reenter-single').waitingLocks), [SINGLE]);
    const thread = named(second, 'reenter-single');
    assert.equal(thread.blockerMissing, true);
    assert.equal(thread.previousSourceKey, named(first, 'reenter-single').sourceKey);
    assert.equal(thread.snapshotChange.status, 'continued');
    assert.deepEqual(thread.snapshotChange.changes.filter(change => change.type === 'waiting-locks'), []);
});

test('lock counts and thread details say that the monitor is not named', () => {
    const [dump] = analyze(withoutReleased('29-ea+3-123'));
    const single = named(dump, 'reenter-single');
    const node = buildThreadDependencyGraph(dump.threads, dump.deadlocks).nodes.find(entry => entry.sourceKey === single.sourceKey);
    assert.equal(node.waitingLockCount, null);
    assert.equal(formatLockCount(node, 'waiting'), 'Not named');
    assert.equal(formatLockCount(node), '0');
    const model = buildThreadDetailsViewModel(single);
    assert.equal(model.hasLocks, true);
    assert.equal(model.lockEvidence.blockerMissing, true);
});

test('only a BLOCKED thread without any named resource has a missing blocker', () => {
    const [waiting] = analyze(JDK27.replaceAll(' BLOCKED ', ' WAITING '));
    for (const thread of waiting.threads) assert.equal(thread.blockerMissing, false);
    const classic = line => analyze([
        'Full thread dump OpenJDK 64-Bit Server VM (27 mixed mode):', '',
        '"worker" #1 [1] prio=5 os_prio=0 cpu=1ms elapsed=2s tid=0x1 nid=1 waiting for monitor entry [0x1000]',
        '   java.lang.Thread.State: BLOCKED (on object monitor)', '\tat app.Work.run(Work.java:1)', ...line, '',
    ].join('\n'))[0].threads[0];
    assert.equal(classic([]).blockerMissing, true);
    assert.equal(classic(['\t- waiting to lock <0xa> (a app.Lock)']).blockerMissing, false);
    assert.equal(classic(['\t- waiting on the Class initialization monitor for app.Config']).blockerMissing, false);
});

// WakeReasonsSample.java.source: main holds every monitor that the six threads re-enter.
for (const file of ['wake-reasons-platform-jdk25.txt', 'wake-reasons-virtual-jdk27.txt']) {
    test(`a wait that timed out or was interrupted blocks like a notified one: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const owned = new Set(ids(named(dump, 'main').heldLocks));
        assert.equal(owned.size, 6);
        for (const reason of ['notified', 'timed-out', 'interrupted']) {
            const single = named(dump, `${reason}-single`), nested = named(dump, `${reason}-nested`);
            assert.equal(single.javaState, 'BLOCKED');
            assert.equal(single.waitingLocks.length, 1);
            assert.ok(owned.has(single.waitingToLock.lockId), reason);
            assert.deepEqual(single.heldLocks, []);
            assert.equal(nested.blockerMissing, true, reason);
            assert.deepEqual(nested.heldLocks, []);
            assert.equal(nested.unresolvedReleasedMonitors.length, 2);
        }
        assert.equal(named(dump, 'main').blockedWaiterCount, 3);
        assert.equal(problem(dump).threads.length, 3);
    });
}

// MonitorRolesSample.java.source: the lock classes are the expected roles. A thread holds
// every Held, and Object.wait() gave up its Released, whatever the dump says or leaves out.
for (const file of ['monitor-roles-platform-jdk28.txt', 'monitor-roles-virtual-jdk28.json']) {
    test(`JDK 28 lists only held monitors, so none of them is the missing one: ${file}`, () => {
        const [dump] = analyze(capture(file));
        const roles = locks => locks.map(lock => lock.lockId.match(/\$(Held|Released)@/)[1]);
        const owner = named(dump, 'main');
        assert.deepEqual(roles(owner.heldLocks), Array(5).fill('Released'));
        for (const [shape, holds] of Object.entries({ single: 0, inner: 1, outer: 1, recursive: 0, middle: 2 })) {
            const waiting = named(dump, `waiting-${shape}`), woken = named(dump, `woken-${shape}`);
            assert.equal(waiting.javaState, 'WAITING');
            assert.equal(waiting.blockerMissing, false, shape);
            assert.deepEqual(roles(waiting.waitingLocks), ['Released'], shape);
            assert.equal(woken.javaState, 'BLOCKED');
            assert.equal(woken.blockerMissing, true, shape);
            assert.deepEqual(woken.waitingLocks, [], shape);
            assert.deepEqual(woken.waitingOnThreadNames, [], shape);
            for (const thread of [waiting, woken]) {
                assert.deepEqual(roles(thread.heldLocks), Array(holds).fill('Held'), thread.threadName);
                assert.deepEqual(thread.unresolvedReleasedMonitors, [], thread.threadName);
            }
        }
        // The dump does not say that main blocks the five threads, so neither does the analysis.
        assert.equal(owner.blockedWaiterCount, 0);
        assert.equal(problem(dump).threads.length, 5);
    });
}

// JDK 8 has no 're-lock' wording. vframe.cpp prints 'waiting on' for the monitor in both states.
test('JDK 8 names the monitor of a notified thread as the one it waits on', () => {
    const text = state => [
        'Full thread dump OpenJDK 64-Bit Server VM (25.402-b06 mixed mode):', '',
        '"waiter" #12 prio=5 os_prio=0 tid=0x00007f0000000001 nid=0x1a03 in Object.wait() [0x00007f0000001000]',
        `   java.lang.Thread.State: ${state} (on object monitor)`,
        '\tat java.lang.Object.wait(Native Method)', '\t- waiting on <0x00000000d5f10000> (a java.lang.Object)',
        '\tat java.lang.Object.wait(Object.java:502)', '\tat app.Work.await(Work.java:10)',
        '\t- locked <0x00000000d5f10000> (a java.lang.Object)', '\t- locked <0x00000000d5f20000> (a java.lang.Object)', '',
        '"owner" #13 prio=5 os_prio=0 tid=0x00007f0000000002 nid=0x1a04 runnable [0x00007f0000002000]',
        '   java.lang.Thread.State: RUNNABLE', '\tat app.Work.run(Work.java:20)', '\t- locked <0x00000000d5f10000> (a java.lang.Object)', '',
    ].join('\n');
    const [dump] = analyze(text('BLOCKED'));
    const waiter = named(dump, 'waiter');
    assert.equal(waiter.blockerMissing, false);
    assert.equal(waiter.waitingToLock.lockId, '0x00000000d5f10000');
    assert.deepEqual(waiter.waitingLocks.map(lock => lock.kind), ['monitor-enter']);
    assert.deepEqual(ids(waiter.heldLocks), ['0x00000000d5f20000']);
    assert.equal(waiter.scenarioKey, 'monitor-contention');
    assert.equal(named(dump, 'owner').blockedWaiterCount, 1);
    assert.equal(problem(dump), undefined);
    const shown = buildRawDumpModel(dump).occurrences.filter(entry => entry.sourceKey === waiter.sourceKey);
    assert.deepEqual(shown.map(entry => [entry.kind, entry.contended]), [['monitor-enter', true], ['monitor', false]]);

    const [waiting] = analyze(text('WAITING'));
    assert.equal(named(waiting, 'waiter').waitingToLock, null);
    assert.deepEqual(named(waiting, 'waiter').waitingLocks.map(lock => lock.kind), ['monitor-wait']);
    assert.equal(named(waiting, 'owner').blockedWaiterCount, 0);
});

test('the released monitor is listed up to 28+17', () => {
    for (const version of ['21.0.8+9-LTS', '25.0.4.0.4', '27+35-2325', '28-ea+17-1200', '28-beta+17-ea']) assert.equal(listsReleasedMonitor(version), true, version);
    for (const version of ['28-ea+18-1300', '28-beta+26-ea', '28+36', '28.0.1+9', '29-ea+3']) assert.equal(listsReleasedMonitor(version), false, version);
    for (const version of [null, undefined, '', 'unknown', '28', '28-internal+0-adhoc.user.jdk']) assert.equal(listsReleasedMonitor(version), null, String(version));
});
