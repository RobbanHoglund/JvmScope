// A dump that is hard to read must never look healthier, or blame another thread.
// The programs in fixtures/dump-reading/*.java.source define the expected roles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { deadlockDiagrams } from '../../assets/javautils/tda/relationship-diagram.js';
import { evaluateSelectorOrEventLoopPattern, isEventLoopWaitingInCallback } from '../../assets/javautils/tda/generic-classification.js';
import { analyzeThreadDump, parseDeadlocks } from '../../assets/javautils/tda/parser.js';

const capture = name => readFileSync(join(import.meta.dirname, 'fixtures/dump-reading', name), 'utf8').replaceAll('\r\n', '\n');
const named = (dump, name) => dump.threads.find(thread => thread.threadName === name);
const names = dump => dump.threads.map(thread => thread.threadName);
const header = (name, id) => `"${name}" #${id} [${id}] prio=5 os_prio=0 cpu=1.00ms elapsed=2.00s tid=0x${id} nid=${id} runnable  [0x1000]`;
const block = (name, id, ...lines) => [header(name, id), '   java.lang.Thread.State: RUNNABLE', ...lines, '', ''].join('\n');
const dump = (...blocks) => `Full thread dump OpenJDK 64-Bit Server VM (27 mixed mode):\n\n${blocks.join('')}JNI global refs: 1, weak refs: 0\n`;
const frames = thread => thread.stackLines.filter(line => /^\s*at /.test(line)).map(line => line.trim());

test('a real deadlock through JNI MonitorEnter is reported with both participants', () => {
    const [snapshot] = analyzeThreadDumpData(capture('jni-deadlock-jdk27.txt')).parsedDumps;
    assert.match(snapshot.rawText, /in JNI, which is held by "jni-1"/, 'the capture must contain the JNI wording');
    assert.deepEqual(snapshot.deadlocks.map(cycle => cycle.threads.map(item => [item.threadName, item.heldBy])),
        [[['jni-0', 'jni-1'], ['jni-1', 'jni-0']]]);
    assert.deepEqual(snapshot.threads.filter(thread => thread.isDeadlocked).map(thread => thread.threadName).sort(), ['jni-0', 'jni-1']);
    assert.ok(snapshot.deadlocks[0].threads.every(item => /^0x/.test(item.waitingLockId)));
    const [finding] = snapshot.smartAnalysis.findings;
    assert.equal(finding.id, 'confirmed-deadlock');
    assert.equal(finding.severity, 'critical');
    const diagrams = deadlockDiagrams(snapshot.deadlocks[0], snapshot.threads);
    assert.deepEqual(diagrams.map(diagram => diagram.closed), [true]);
});

const report = (...entries) => ['Found one Java-level deadlock:', '=============================', ...entries.flatMap(entry => [...entry, '']),
    'Java stack information for the threads listed above:', ''].join('\n');
const waits = (name, lock, owner) => [`"${name}":`, `  waiting to lock monitor 0x1 (object ${lock}, a java.lang.Object),`, owner];

test('a participant whose owner cannot be read stays in the deadlock without an invented owner', () => {
    const text = dump(block('A', 11), block('B', 12))
        + report(waits('A', '0xa', '  which is held by "B"'), waits('B', '0xb', '  which is held by UNKNOWN_owner_addr=12345'));
    const [snapshot] = analyzeThreadDumpData(text).parsedDumps;
    assert.deepEqual(snapshot.deadlocks[0].threads.map(item => [item.threadName, item.heldBy]), [['A', 'B'], ['B', null]]);
    assert.equal(snapshot.threads.filter(thread => thread.isDeadlocked).length, 2);
    assert.deepEqual(snapshot.diagnostics.identityWarnings, ['The deadlock owner that "B" waits for could not be read from the JVM report.']);
    assert.ok(deadlockDiagrams(snapshot.deadlocks[0], snapshot.threads).every(diagram => !diagram.closed), 'no return path is assumed');
});

test('a deadlock report without readable participants is still a deadlock', () => {
    const text = dump(block('A', 11)) + 'Found one Java-level deadlock:\n=============================\n';
    const [snapshot] = analyzeThreadDumpData(text).parsedDumps;
    assert.deepEqual(snapshot.deadlocks.map(cycle => cycle.threads), [[]]);
    assert.equal(snapshot.smartAnalysis.findings[0].id, 'confirmed-deadlock');
    assert.match(snapshot.diagnostics.identityWarnings[0], /participants of deadlock cycle 1 could not be read/);
});

test('a line break in a deadlocked thread name does not move its lock to the previous participant', () => {
    const [cycle] = parseDeadlocks(report(waits('A', '0xa', '  which is held by "B"'), waits('order\n4711', '0xc', '  which is held by "A"')));
    assert.deepEqual(cycle.threads.map(item => [item.threadName, item.waitingLockId, item.heldBy]), [['A', '0xa', 'B']]);
});

test('a deadlock report copied without its indentation keeps the locks and owners', () => {
    const text = report(waits('A', '0xa', '  which is held by "B"'), waits('B', '0xb', '  in JNI, which is held by "A"')).replace(/^ +/gm, '');
    assert.deepEqual(parseDeadlocks(text)[0].threads.map(item => [item.waitingLockId, item.heldBy]), [['0xa', 'B'], ['0xb', 'A']]);
});

test('a real thread name with a line break is reported as unread, not merged into the previous thread', () => {
    const result = analyzeThreadDumpData(capture('line-break-name-jdk27.txt'));
    const [snapshot] = result.parsedDumps;
    const before = named(snapshot, 'before'), after = named(snapshot, 'after');
    assert.equal(before.javaState, 'WAITING');
    assert.deepEqual(before.heldLocks, []);
    assert.ok(!before.rawBlock.join('\n').includes('4711'));
    assert.deepEqual(after.waitingOnThreadNames, [], 'the owner is the unread thread, so it is not observed');
    assert.equal(result.parserResult.status, 'partial');
    assert.equal(result.parserResult.diagnostics.unparsedThreadHeaders, 1);
    assert.equal(result.parserResult.diagnostics.interruptedThreadBlocks, 0, 'one cause gives one warning');
    assert.match(result.parserResult.warnings.join(' '), /1 suspected thread header\(s\) could not be parsed/);
});

test('a split header is also noticed when it is the first thread', () => {
    const result = analyzeThreadDump(dump(block('order\n4711', 11, '\tat a.A.run(A.java:1)'), block('next', 12, '\tat b.B.run(B.java:1)')));
    assert.deepEqual(result.snapshots[0].parsedThreads.map(thread => thread.threadName), ['next']);
    assert.equal(result.diagnostics.unparsedThreadHeaders, 1);
    assert.equal(result.status, 'partial');
});

const trace = ['2026-01-01 12:00:00,123 ERROR [http-1] c.e.Service - boom', 'java.lang.IllegalStateException: boom',
    '\tat com.example.Service.call(Service.java:10)', 'Caused by: java.io.IOException: closed', '\tat com.example.Other.go(Other.java:5)', ''].join('\n');

test('application output between two threads does not become a stack of the first thread', () => {
    const result = analyzeThreadDump(dump(block('A', 11, '\tat a.A.run(A.java:1)'), trace, block('B', 12, '\tat b.B.run(B.java:1)')));
    const [a, b] = result.snapshots[0].parsedThreads;
    assert.deepEqual(frames(a), ['at a.A.run(A.java:1)']);
    assert.deepEqual(frames(b), ['at b.B.run(B.java:1)']);
    assert.equal(result.status, 'partial');
    assert.equal(result.diagnostics.interruptedThreadBlocks, 1);
    assert.match(result.warnings.join(' '), /Other output interrupts the thread list in 1 place\(s\)/);
});

for (const [name, lines] of [
    ['on its own line', ['java.lang.IllegalStateException: boom']],
    ['after a log prefix', ['12:00:00 ERROR request failed com.example.BrokenException: boom']],
    ['without a message', ['com.example.Broken']],
]) {
    test(`an exception ${name} inside a block ends it before the foreign frames`, () => {
        const result = analyzeThreadDump(dump(block('A', 11, '\tat a.A.run(A.java:1)', ...lines, '\tat com.example.Service.call(Service.java:10)'), block('B', 12)));
        assert.deepEqual(frames(result.snapshots[0].parsedThreads[0]), ['at a.A.run(A.java:1)']);
        assert.equal(result.diagnostics.interruptedThreadBlocks, 1);
    });
}

test('a wrapped frame or a single log line inside a block keeps the rest of the stack', () => {
    for (const line of ['Bar.java:12)', 'IllegalStateException.java:5)', '[12.345s][info][gc] GC(5) Pause Young (Normal) 3M->1M(16M) 1.2ms',
        '2026-01-01 12:00:00,123 INFO [main] c.e.App - started']) {
        const result = analyzeThreadDump(dump(block('A', 11, '\tat a.A.first(A.java:1)', line, '\tat a.A.second(A.java:2)', '\t- locked <0xa> (a java.lang.Object)')));
        assert.equal(result.status, 'success', line);
        assert.deepEqual(frames(result.snapshots[0].parsedThreads[0]), ['at a.A.first(A.java:1)', 'at a.A.second(A.java:2)']);
        assert.equal(result.snapshots[0].parsedThreads[0].heldLocks.length, 1);
    }
});

test('output before and after a complete dump, lost indentation and double spacing are not interruptions', () => {
    const text = dump(block('A', 11, '\tat a.A.run(A.java:1)', '', '   Locked ownable synchronizers:', '\t- None'), block('B', 12, '\tat b.B.run(B.java:1)'));
    for (const [name, value] of [['surrounded', `${trace}\n${text}\n${trace}`], ['unindented', text.replace(/^\s+(?=\S)/gm, '')],
        ['unindented blocks', text.replace(/^[ \t]+/gm, '')], ['double-spaced', text.replaceAll('\n', '\r\r\n')]]) {
        const result = analyzeThreadDump(value);
        assert.equal(result.status, 'success', name);
        assert.deepEqual(result.snapshots[0].parsedThreads.map(thread => [thread.threadName, thread.stackFrames]), [['A', 1], ['B', 1]], name);
    }
});

test('a separator between two joined file dumps is not an interruption', () => {
    const file = readFileSync(join(import.meta.dirname, 'fixtures/runtime/jdk27-dump-to-file.txt'), 'utf8').replaceAll('\r\n', '\n');
    const [alone] = analyzeThreadDump(file).snapshots, joined = analyzeThreadDump(`${file}\n=== second dump ===\n${file}`);
    assert.equal(joined.status, 'success');
    assert.deepEqual(joined.snapshots.map(snapshot => snapshot.parsedThreads.map(thread => [thread.threadName, thread.stackFrames])),
        Array(2).fill(alone.parsedThreads.map(thread => [thread.threadName, thread.stackFrames])));
    assert.ok(!joined.snapshots[0].parsedThreads.at(-1).rawBlock.join('\n').includes('second dump'));
});

test('a damaged header with a long blank run is read in linear time', () => {
    const line = `"a" #1 [1] prio=5 os_prio=0 cpu=1.00ms elapsed=1.00s tid=0x1 nid=1 ${' '.repeat(20_000)}x`;
    const started = performance.now();
    analyzeThreadDump(`Full thread dump OpenJDK 64-Bit Server VM (27):\n\n${line}\n`);
    assert.ok(performance.now() - started < 5_000, 'this took more than 90 seconds with a backtracking pattern');
});

test('a real Netty event loop is only expected while it selects, not while a callback blocks it', () => {
    const [snapshot] = analyzeThreadDumpData(capture('netty-event-loops-jdk27.txt')).parsedDumps;
    const selecting = named(snapshot, 'nioEventLoopGroup-3-1');
    assert.equal(selecting.scenarioKey, 'selector-event-loop');
    assert.match(selecting.scenarioReason, /usually expected/);
    for (const [name, key] of [['nioEventLoopGroup-2-1', 'parked'], ['nioEventLoopGroup-2-2', 'sleeping'], ['nioEventLoopGroup-2-3', 'parked']]) {
        const thread = named(snapshot, name);
        assert.equal(thread.scenarioKey, key, name);
        assert.doesNotMatch(thread.scenarioReason, /usually expected/);
        assert.match(thread.scenarioReason, /runs an event loop, which serves nothing else while it waits/);
    }
});

const loopThread = (javaState, ...above) => ({ javaState, stackLines: [...above, 'io.netty.channel.nio.NioEventLoop.run(NioEventLoop.java:562)',
    'java.lang.Thread.run(Thread.java:1583)'].map(frame => `\tat ${frame}`) });

test('event-loop role depends on what runs above the loop frame', () => {
    const isLoop = thread => evaluateSelectorOrEventLoopPattern(thread) !== null;
    // Library code that reads and decodes on the loop is the loop's own work.
    assert.equal(isLoop(loopThread('RUNNABLE', 'java.base@27/sun.nio.ch.SocketDispatcher.read0(Native Method)', 'io.netty.channel.nio.AbstractNioByteChannel$NioByteUnsafe.read(AbstractNioByteChannel.java:1)')), true);
    for (const frame of ['com.example.Handler.parse(Handler.java:40)', 'app//com.example.Handler.parse(Handler.java:40)',
        'com.example.Handler$$Lambda/0x0000000012040400.run(Unknown Source)']) {
        assert.equal(isLoop(loopThread('RUNNABLE', frame)), false, frame);
        assert.equal(isEventLoopWaitingInCallback(loopThread('RUNNABLE', frame)), false, 'running is not waiting');
    }
    // A method reference leaves no application frame, but the loop still waits.
    const join = loopThread('WAITING', 'jdk.internal.misc.Unsafe.park(Native Method)', 'java.util.concurrent.CompletableFuture.join(CompletableFuture.java:2117)',
        'io.netty.util.concurrent.AbstractEventExecutor.runTask(AbstractEventExecutor.java:173)');
    assert.equal(isLoop(join), false);
    assert.equal(isEventLoopWaitingInCallback(join), true);
    // A virtual thread parks in the JDK's own poller while it selects.
    const virtual = { javaState: 'WAITING', stackLines: ['java.base/java.lang.VirtualThread.park(VirtualThread.java:738)',
        'java.base/sun.nio.ch.Poller.pollSelector(Poller.java:1)', 'java.base/sun.nio.ch.EPollSelectorImpl.doSelect(EPollSelectorImpl.java:118)',
        'example.Server.run(Server.java:9)'].map(frame => `\tat ${frame}`) };
    assert.equal(isLoop(virtual), true);
    assert.equal(isEventLoopWaitingInCallback(virtual), false);
    assert.equal(isEventLoopWaitingInCallback({ javaState: 'WAITING', stackLines: ['\tat java.lang.Object.wait0(Native Method)'] }), false);
});
