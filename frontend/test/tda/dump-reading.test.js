// A dump that is hard to read must never look healthier, or blame another thread.
// The programs in fixtures/dump-reading/*.java.source define the expected roles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { describeLockCoverage } from '../../assets/javautils/tda/lock-coverage.js';
import { deadlockDiagrams } from '../../assets/javautils/tda/relationship-diagram.js';
import { evaluateSelectorOrEventLoopPattern, eventLoopWaitReason, isGenericSelectorOrEventLoopThread } from '../../assets/javautils/tda/generic-classification.js';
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
    for (const thread of snapshot.threads.filter(item => item.isDeadlocked)) {
        assert.equal(thread.blockerMissing, false, 'the deadlock report names the monitor and its owner');
        assert.doesNotMatch(describeLockCoverage(thread), /does not name|unknown/);
    }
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

const deadlocked = snapshot => snapshot.threads.filter(thread => thread.isDeadlocked).map(thread => thread.threadName);
const findings = snapshot => snapshot.smartAnalysis.findings.map(finding => finding.id);

test('real thread names with deadlock text or a quoted name confirm no deadlock and invent no thread', () => {
    const result = analyzeThreadDumpData(capture('deadlock-text-in-name-jdk27.txt'));
    const [snapshot] = result.parsedDumps;
    assert.match(snapshot.rawText, /^Found one Java-level deadlock:\n"main":$/m, 'the capture must contain the misleading lines');
    assert.deepEqual(snapshot.deadlocks, []);
    assert.deepEqual(deadlocked(snapshot), []);
    assert.ok(!findings(snapshot).includes('confirmed-deadlock'));
    assert.deepEqual(names(snapshot), ['main', 'Common-Cleaner', 'ordinary-request', 'another-request', 'quote "one"    two', 'VM Thread']);
    assert.equal(result.parserResult.status, 'partial');
    assert.equal(result.parserResult.diagnostics.unparsedThreadHeaders, 2);
    assert.equal(result.parserResult.diagnostics.unreadDeadlockReports, 0, 'one cause gives one warning');
});

for (const [name, threadName] of [
    ['a marker and a participant', 'order\nFound one Java-level deadlock:\n"A":\nend'],
    ['a complete report', `order\n${report(waits('A', '0xa', '  which is held by "B"'), waits('B', '0xb', '  which is held by "A"'))}end`],
    ['a balanced quote before the marker', 'a"b\nFound one Java-level deadlock:\n=============================\n"A":\nend'],
]) {
    test(`a thread name with ${name} is not a deadlock report`, () => {
        const result = analyzeThreadDumpData(dump(block('A', 11), block('B', 12), block(threadName, 13), block('C', 14)));
        const [snapshot] = result.parsedDumps;
        assert.deepEqual([names(snapshot), snapshot.deadlocks, deadlocked(snapshot), findings(snapshot)], [['A', 'B', 'C'], [], [], []]);
        assert.equal(result.parserResult.status, 'partial');
    });
}

test('a deadlock needs a positive report from the JVM, not only its marker', () => {
    const threads = dump(block('A', 11), block('B', 12));
    const [none] = analyzeThreadDumpData(`${threads}Found 0 Java-level deadlock: none\n`).parsedDumps;
    assert.deepEqual([none.deadlocks, findings(none), none.parsingStatus], [[], [], 'success']);
    for (const tail of ['Found one Java-level deadlock:\n', 'Found one Java-level deadlock:\n"A": see the ticket\n', 'Found one Java-level deadlock:\n"A":\n"B":\n']) {
        const result = analyzeThreadDumpData(threads + tail);
        assert.deepEqual([result.parsedDumps[0].deadlocks, findings(result.parsedDumps[0])], [[], []], tail);
        assert.equal(result.parserResult.status, 'partial', 'the doubt is reported');
        assert.match(result.parserResult.warnings.join(' '), /1 line\(s\) announce a Java-level deadlock without a readable JVM report\. A deadlock is neither confirmed nor ruled out/);
    }
    const prefixed = analyzeThreadDumpData(`${threads}2026-01-01 ERROR Found one Java-level deadlock:\n"A":\n`);
    assert.deepEqual([prefixed.parserResult.status, prefixed.parsedDumps[0].deadlocks], ['success', []]);
});

test('a finished deadlock report takes no later thread', () => {
    const released = waits('A', '0xa', '  which has now been released');
    const start = ['Found one Java-level deadlock:', '=============================', ...released, ''].join('\n');
    for (const end of ['Found 1 deadlock.', 'Found a total of 1 deadlock.', 'Java stack information for the threads listed above:', 'JNI global refs: 1']) {
        const [snapshot] = analyzeThreadDumpData(`${dump(block('A', 11), block('B', 12))}${start}\n${end}\n"B":\n`).parsedDumps;
        assert.deepEqual(snapshot.deadlocks.map(cycle => cycle.threads.map(item => [item.threadName, item.heldBy])), [[['A', null]]], end);
        assert.deepEqual(deadlocked(snapshot), ['A'], end);
    }
    const [first] = analyzeThreadDumpData(`Full thread dump OpenJDK 64-Bit Server VM (27):\n\n${start}\n${block('A', 11)}${block('B', 12)}`).parsedDumps;
    assert.deepEqual([names(first), deadlocked(first)], [['A', 'B'], ['A']], 'a report before the threads');
});

test('half of a broken name in a real report never points at another thread', () => {
    const threads = dump(block('main', 11), block('A', 12), block('B', 13));
    const check = (entries, expected) => {
        const [snapshot] = analyzeThreadDumpData(threads + report(...entries)).parsedDumps;
        assert.deepEqual(snapshot.deadlocks.map(cycle => cycle.threads.map(item => [item.threadName, item.heldBy])), [expected]);
        assert.equal(snapshot.threads.find(thread => thread.threadName === 'main').isDeadlocked, false);
        assert.ok(snapshot.diagnostics.identityWarnings.some(warning => /could not be read from the JVM report/.test(warning)));
    };
    // The participant is called: order, line break, "main
    check([waits('order\n"main', '0xa', '  which is held by "A"'), waits('A', '0xb', '  which is held by "order\n"main"')], [['A', null]]);
    // The participant is called: main": line break, tail
    check([waits('main":\ntail', '0xa', '  which is held by "A"'), waits('A', '0xb', '  which is held by "main":\ntail"')], [['A', null]]);
    // The same with an underline, and with a line that closes the name too early
    check([waits('A', '0xb', '  which is held by "main"\n====="'), waits('main"\n=====', '0xa', '  which is held by "A"')], [['A', null]]);
    check([waits('x\nmain":\n"main', '0xa', '  which is held by "A"'), waits('A', '0xb', '  which is held by "x\nmain":\n"main"')], [['A', null]]);
    check([waits('A', '0xb', '  which is held by "main"\n"main":\nx"'), waits('B', '0xc', '  which is held by "A"')], [['A', null], ['B', 'A']]);
    // The owner is called: main" line break, tail
    check([waits('A', '0xb', '  which is held by "main"\ntail"'), waits('B', '0xc', '  which is held by "A"')], [['A', null], ['B', 'A']]);
});

test('a deadlocked name that looks like a thread header stays a participant', () => {
    const name = 'a" #5 prio=5 b';
    const result = analyzeThreadDumpData(dump(block(name, 11), block('B', 12), block('C', 13))
        + report(waits(name, '0xa', '  which is held by "B"'), waits('B', '0xb', `  which is held by "${name}"`)));
    assert.deepEqual(result.parsedDumps[0].deadlocks[0].threads.map(item => [item.threadName, item.heldBy]), [[name, 'B'], ['B', name]]);
    assert.deepEqual([names(result.parsedDumps[0]), deadlocked(result.parsedDumps[0]), result.parserResult.status], [[name, 'B', 'C'], [name, 'B'], 'success']);
});

test('other JVM wordings keep the participant without an invented owner', () => {
    const entry = (name, ...lines) => [`"${name}":`, ...lines];
    const [snapshot] = analyzeThreadDumpData(dump(block('A', 11), block('B', 12), block('C', 13)) + report(
        entry('A', '  waiting to lock JVM TI raw monitor 0x5,', '  which is held by "B"'),
        entry('B', '  waiting for ownable synchronizer 0xb, (a java.util.concurrent.locks.ReentrantLock$NonfairSync),', '  which is held by UNKNOWN_owner_addr=0x77'),
        entry('C', '  waiting to lock monitor 0x1 (object 0xc, a java.lang.Object),', '  which has now been released'),
    )).parsedDumps;
    assert.deepEqual(snapshot.deadlocks[0].threads.map(item => [item.threadName, item.waitingLockId, item.heldBy]),
        [['A', null, 'B'], ['B', '0xb', null], ['C', '0xc', null]]);
    assert.deepEqual(deadlocked(snapshot), ['A', 'B', 'C']);
});

test('the rest of a broken name is not a thread, in any position', () => {
    for (const [name, blocks] of [['first', [block('order\n"other', 11), block('B', 12)]], ['between', [block('A', 13), block('order\n"other', 11), block('B', 12)]],
        ['more quotes', [block('order\n""other"', 11), block('B', 12)]], ['same end as a real thread', [block('order\n"B', 11), block('B', 12)]],
        ['quote first', [block('"order\n"other', 11), block('B', 12)]], ['several lines', [block('order\n\nnext\n"other', 11), block('B', 12)]]]) {
        const result = analyzeThreadDump(dump(...blocks));
        assert.deepEqual(result.snapshots[0].parsedThreads.map(thread => thread.threadName), name === 'between' ? ['A', 'B'] : ['B'], name);
        assert.equal(result.diagnostics.unparsedThreadHeaders, 1, name);
        assert.equal(result.status, 'partial', name);
    }
});

test('names with quotes and blanks on one line, and quoted output, stay readable', () => {
    const quoted = ['say "hi"', 'one " quote', '"', '  padded  ', 'a": b', 'x" #7 y'];
    const result = analyzeThreadDump(`"unclosed preamble\n${dump(...quoted.map((name, index) => block(name, 21 + index)), '"key": "value",\n', block('last', 40))}`);
    assert.deepEqual(result.snapshots[0].parsedThreads.map(thread => thread.threadName), [...quoted, 'last']);
    assert.equal(result.diagnostics.unparsedThreadHeaders, 0);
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

for (const indent of ['', '  ', '    ', '        ', '\t', '\t\t']) {
    test(`an exception indented with ${JSON.stringify(indent)} leaves the thread its own stack, locks and state`, () => {
        for (const start of ['java.lang.IllegalStateException: boom', 'Caused by: java.io.IOException: boom', 'Suppressed: java.io.IOException: boom', 'BrokenException: boom',
            'Exception in thread "main" java.lang.IllegalStateException', '12:00:00 ERROR request failed com.example.BrokenException: boom']) for (const gap of ['', '\n']) {
            const own = block('A', 11, '\tat a.A.run(A.java:1)', '\t- locked <0x1> (a java.lang.Object)').trimEnd();
            const foreign = [indent + start, `${indent}\tat java.lang.Thread.sleep(Native Method)`, '\t- locked <0xabc> (a java.lang.Object)', '   java.lang.Thread.State: BLOCKED (on object monitor)', '', ''].join('\n');
            const result = analyzeThreadDumpData(dump(`${own}\n${gap}${foreign}`, block('B', 12, '\tat b.B.run(B.java:1)')));
            const [a, b] = result.parsedDumps[0].threads;
            assert.deepEqual([frames(a), a.heldLocks.map(lock => lock.lockId), a.javaState, a.scenarioKey], [['at a.A.run(A.java:1)'], ['0x1'], 'RUNNABLE', null], start);
            assert.deepEqual(frames(b), ['at b.B.run(B.java:1)']);
            assert.equal(result.parserResult.status, 'partial');
        }
    });
}

test('a second state in one block belongs to a thread that lost its header', () => {
    const lost = block('lost', 12, '\tat java.lang.Thread.sleep(Native Method)').split('\n').slice(1).join('\n').replace('RUNNABLE', 'TIMED_WAITING (sleeping)');
    const result = analyzeThreadDump(dump(block('A', 11, '\tat a.A.run(A.java:1)'), lost, block('B', 13)));
    const [a] = result.snapshots[0].parsedThreads;
    assert.deepEqual([a.javaState, frames(a)], ['RUNNABLE', ['at a.A.run(A.java:1)']]);
    assert.equal(result.diagnostics.interruptedThreadBlocks, 1);
});

test('exception classes in the thread\'s own stack are not foreign output', () => {
    const own = ['\tat com.example.BrokenException.<init>(BrokenException.java:5)', '\t- locked <0x1> (a com.example.BrokenException)',
        '\t- waiting on the Class initialization monitor for com.example.BrokenException', '\tat com.example.Error.run(Error.java:7)'];
    const result = analyzeThreadDump(dump(block('A', 11, ...own)));
    assert.equal(result.status, 'success');
    assert.equal(frames(result.snapshots[0].parsedThreads[0]).length, 2);
});

test('a wrapped frame or a single log line inside a block keeps the rest of the stack', () => {
    for (const line of ['Bar.java:12)', 'IllegalStateException.java:5)', '[12.345s][info][gc] GC(5) Pause Young (Normal) 3M->1M(16M) 1.2ms',
        '2026-01-01 12:00:00,123 INFO [main] c.e.App - started', '12.345: [GC (Allocation Failure) 3M->1M(16M), 0.0012 secs]']) {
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
        assert.match(thread.scenarioReason, /this event-loop thread serves nothing else while it waits/);
    }
});

const loopThread = (javaState, ...above) => ({ javaState, stackLines: [...above, 'io.netty.channel.nio.NioEventLoop.run(NioEventLoop.java:562)',
    'java.lang.Thread.run(Thread.java:1583)'].map(frame => `\tat ${frame}`) });

test('a loop is only expected when nothing but its own work runs above the loop frame', () => {
    const isLoop = thread => evaluateSelectorOrEventLoopPattern(thread) !== null;
    // Library code that reads and decodes on the loop is the loop's own work.
    assert.equal(isLoop(loopThread('RUNNABLE', 'java.base@27/sun.nio.ch.SocketDispatcher.read0(Native Method)', 'io.netty.channel.nio.AbstractNioByteChannel$NioByteUnsafe.read(AbstractNioByteChannel.java:1)')), true);
    for (const frame of ['com.example.Handler.parse(Handler.java:40)', 'app//com.example.Handler.parse(Handler.java:40)',
        'com.example.Handler$$Lambda/0x0000000012040400.run(Unknown Source)']) {
        assert.equal(isLoop(loopThread('RUNNABLE', frame)), false, frame);
        assert.equal(eventLoopWaitReason(loopThread('RUNNABLE', frame)), null, 'running is not waiting');
    }
    // A method reference leaves no application frame, but the loop still waits.
    const join = loopThread('WAITING', 'jdk.internal.misc.Unsafe.park(Native Method)', 'java.util.concurrent.CompletableFuture.join(CompletableFuture.java:2117)',
        'io.netty.util.concurrent.AbstractEventExecutor.runTask(AbstractEventExecutor.java:173)');
    assert.equal(isLoop(join), false);
    assert.match(eventLoopWaitReason(join), /event-loop thread serves nothing else/);
    // A virtual thread parks in the JDK's own poller while it selects.
    const virtual = { javaState: 'WAITING', stackLines: ['java.base/java.lang.VirtualThread.park(VirtualThread.java:738)',
        'java.base/sun.nio.ch.Poller.pollSelector(Poller.java:1)', 'java.base/sun.nio.ch.EPollSelectorImpl.doSelect(EPollSelectorImpl.java:118)',
        'example.Server.run(Server.java:9)'].map(frame => `\tat ${frame}`) };
    assert.equal(isLoop(virtual), true);
    assert.equal(eventLoopWaitReason(virtual), null);
    assert.equal(eventLoopWaitReason({ javaState: 'WAITING', stackLines: ['\tat java.lang.Object.wait0(Native Method)'] }), null);
});

test('real event loops: a callback is never hidden by its own selector, and CPU follows the loop role', () => {
    const [, snapshot] = analyzeThreadDumpData(capture('event-loop-callbacks-jdk27.txt')).parsedDumps;
    const scenario = name => named(snapshot, name).scenarioKey;
    assert.match(named(snapshot, 'nioEventLoopGroup-2-1').topFrame, /WEPoll\.wait/, 'this callback selects on its own selector');
    assert.equal(scenario('nioEventLoopGroup-2-1'), null);
    assert.equal(scenario('nioEventLoopGroup-2-2'), 'monitor-contention');
    assert.match(named(snapshot, 'nioEventLoopGroup-2-2').scenarioReason, /this event-loop thread serves nothing else while it waits/);
    assert.equal(scenario('nioEventLoopGroup-2-3'), 'hot-selector-event-loop');
    assert.deepEqual(named(snapshot, 'nioEventLoopGroup-2-3').findings.map(finding => finding.key), ['infra-hot']);
    assert.equal(scenario('nioEventLoopGroup-2-4'), null, 'a callback reads a blocking socket');
    for (const name of ['nioEventLoopGroup-2-5', 'jetty-46']) assert.equal(scenario(name), 'selector-event-loop', name);
    // Jetty hands its selector to another thread before it runs a handler.
    assert.equal(scenario('jetty-49'), 'parked');
    assert.doesNotMatch(named(snapshot, 'jetty-49').scenarioReason, /event-loop|selector/);
});

test('one real select call with a waiting action is not called an event loop', () => {
    const thread = named(analyzeThreadDumpData(capture('one-shot-selector-jdk27.txt')).parsedDumps[0], 'one-shot');
    assert.equal(thread.scenarioKey, 'parked');
    assert.match(thread.scenarioReason, /it waits inside a selector callback, so other work for this thread may be delayed/);
    assert.doesNotMatch(thread.scenarioReason, /event.loop/i);
});

test('a waiting loop without a visible callback is not called expected', () => {
    for (const frame of ['org.eclipse.jetty.io.ManagedSelector.select(ManagedSelector.java:1)', 'io.netty.channel.nio.NioEventLoop.run(NioEventLoop.java:562)',
        'io.netty.channel.SingleThreadIoEventLoop.run(SingleThreadIoEventLoop.java:1)', 'sun.nio.ch.EPollSelectorImpl.doSelect(EPollSelectorImpl.java:1)']) {
        for (const javaState of ['BLOCKED', 'WAITING', 'TIMED_WAITING']) {
            const thread = { javaState, stackLines: [`\tat ${frame}`] };
            assert.equal(evaluateSelectorOrEventLoopPattern(thread), null, `${javaState} ${frame}`);
            assert.equal(isGenericSelectorOrEventLoopThread(thread), true, 'the role stays');
        }
        assert.ok(evaluateSelectorOrEventLoopPattern({ javaState: 'RUNNABLE', stackLines: [`\tat ${frame}`] }), frame);
    }
});

test('constant CPU on an event loop gives the same answer whatever its callback does at the snapshot', () => {
    const loop = 'io.netty.channel.nio.NioEventLoop.run(NioEventLoop.java:562)';
    const select = ['sun.nio.ch.WEPoll.wait(Native Method)', 'sun.nio.ch.WEPollSelectorImpl.doSelect(WEPollSelectorImpl.java:1)', loop];
    const run = (stacks, percent, profile) => analyzeThreadDumpData(stacks.map(([state, stack], index) => `1234:\n2026-10-05T12:00:0${index}.000Z\n${dump([
        `"x" #11 [11] prio=5 os_prio=0 cpu=${100 + index * percent * 10}.00ms elapsed=${10 + index}.00s tid=0x11 nid=11 runnable  [0x1000]`,
        `   java.lang.Thread.State: ${state}`, ...stack.map(frame => `\tat ${frame}`), '', ''].join('\n'))}`).join('\n'), profile ? { cpuProfile: profile } : undefined)
        .parsedDumps.map(snapshot => [snapshot.threads[0].cpuRatePercent, snapshot.threads[0].findings.map(finding => finding.key), findings(snapshot)]);
    const callbacks = ['app.Handler.run(Handler.java:12)', 'reactor.netty.channel.FluxReceive.onInboundNext(FluxReceive.java:1)', 'io.vertx.core.impl.ContextImpl.execute(ContextImpl.java:1)'];
    for (const callback of callbacks) for (const [percent, keys] of [[1, []], [3, []], [6, ['infra-hot']]]) {
        const mixed = run([['RUNNABLE', select], ['RUNNABLE', [callback, loop]], ['RUNNABLE', select], ['WAITING', ['jdk.internal.misc.Unsafe.park(Native Method)', callback, loop]]], percent);
        assert.deepEqual(mixed.slice(1).map(([rate, found]) => [rate, found]), Array(3).fill([percent, keys]), `${callback} ${percent}%`);
        assert.ok(mixed.every(([, , ids]) => !ids.includes('cpu-hot')), 'loop CPU is never attributed to application threads');
    }
    // An ordinary thread keeps the application threshold.
    assert.deepEqual(run([['RUNNABLE', ['app.Work.run(Work.java:1)']], ['RUNNABLE', ['app.Work.run(Work.java:1)']]], 3)[1].slice(0, 2), [3, ['cpu-hot']]);
});
