import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeThreadDumpData } from '../../assets/javautils/tda/analysis.js';
import { analyzeThreadDump, parseThreadDump } from '../../assets/javautils/tda/parser.js';
import { buildThreadDetailsViewModel } from '../../assets/javautils/tda/thread-modal.js';

// Synthetic samples based on OpenJDK 5608271b38 (JDK-8394915), including
// edge cases a short real capture cannot reliably produce.
const at = second => '2026-11-25T12:00:' + second + 'Z';
const time = at('00.001');
const object = 'java.lang.Thread@75b84c92';
const frame = 'demo.Worker.run(Worker.java:1)';
const worker = { tid: 42, name: 'worker', state: 'RUNNABLE', stack: [frame], time, threadObj: object };
const json = (records, root = {}) => JSON.stringify({ threadDump: {
    formatVersion: 2, processId: 4414, time, runtimeVersion: '28-ea+26',
    threadContainers: [{ container: '<root>', threads: records, threadCount: records.length }], ...root,
} });
const source = (text, name) => ({ text, name, kind: 'file' });
const compare = (first, second) => analyzeThreadDumpData([source(first, 'first'), source(second, 'second')])
    .parsedDumps[1].threads[0];

test('JDK 28 text restores escaped names once, retains original evidence, units and unknown counters', () => {
    const name = 'pool "A"\nline\\n\\q\t\u0001';
    const header = '#42 ' + JSON.stringify(name) + ' <' + object + '> RUNNABLE cpuTime=30001234 ' + time;
    const text = ['4414', time, '28-ea+26', '', header, '    at ' + frame, '',
        '#43 "" virtual <java.lang.VirtualThread@01ab> WAITING cpuTime=-1 ' + time, '',
        '#44 "new" <java.lang.Thread@1234> RUNNABLE cpuTime=0 ' + time, ''].join('\n');
    const result = analyzeThreadDump(text);
    assert.equal(result.status, 'success');
    const [platform, virtual, zero] = result.snapshots[0].parsedThreads;
    assert.equal(platform.threadName, name);
    assert.equal(platform.threadObj, object);
    assert.equal(platform.cpuTimeNs, '30001234');
    assert.equal(platform.cpuMs, 30.001234);
    assert.equal(platform.javaState, 'RUNNABLE');
    assert.equal(platform.observationTime, time);
    assert.equal(platform.rawHeaderLine, header);
    assert.equal(platform.stackFrames, 1);
    assert.equal(virtual.cpuTimeNs, null);
    assert.equal(virtual.cpuMs, null);
    assert.equal(virtual.isVirtualThread, true);
    assert.equal(virtual.threadName, '');
    assert.equal(zero.cpuMs, 0);
    const facts = buildThreadDetailsViewModel(platform);
    assert.equal(facts.summaryMeta.find(fact => fact.label === 'Thread object').value, object);
    assert.match(facts.coreFacts.find(fact => fact.label === 'CPU total').value, /30001234 ns/);
    assert.equal(buildThreadDetailsViewModel(virtual).coreFacts.find(fact => fact.label === 'CPU total').value, 'Unavailable');
    const legacy = parseThreadDump('#42 "old\\n" RUNNABLE ' + time)[0];
    assert.equal(legacy.threadName, 'old\\n');
    assert.equal(legacy.cpuTimeNs, null);
    assert.equal(legacy.threadObj, null);
});

test('literal Unicode line and paragraph separators stay inside a thread name in text and JSON', () => {
    const name = 'worker\u2028with\u2029separators';
    const header = '#42 "' + name + '" <' + object + '> RUNNABLE cpuTime=123456789 ' + time;
    const body = ['4414', time, '28-ea+26', '', header, '    at ' + frame, ''].join('\n');
    const result = analyzeThreadDumpData([source(body + '\n' + body, 'sequence.txt'),
        source(json([{ ...worker, name, cpuTime: 123456789 }]), 'same.json')]);
    assert.equal(result.parserResult.status, 'success');
    assert.equal(result.parsedDumps.length, 3);
    for (const dump of result.parsedDumps) {
        assert.equal(dump.threads.length, 1);
        const [thread] = dump.threads;
        assert.equal(thread.threadName, name);
        assert.equal(thread.cpuTimeNs, '123456789');
        assert.equal(thread.stackFrames, 1);
        assert.ok(thread.rawBlock.some(line => line.includes(name)));
    }
});

test('JDK 28 JSON accepts both long encodings, preserves raw data, leaves omitted counters unavailable', () => {
    const name = 'quote " slash \\n newline\n';
    const tokens = [0, 123456789, '0', '123456789', '9007199254740993', '9223372036854775807'];
    for (const value of tokens) {
        const raw = json([{ ...worker, name, cpuTime: value },
            { ...worker, tid: 43, virtual: true, threadObj: 'java.lang.VirtualThread@dead' }]);
        const [platform, virtual] = parseThreadDump(raw);
        assert.equal(platform.cpuTimeNs, String(value));
        assert.equal(platform.cpuMs, Number(value) / 1_000_000);
        assert.equal(platform.threadName, name);
        assert.equal(platform.rawBlock[0], raw);
        assert.equal(platform.threadObj, object);
        assert.equal(virtual.cpuMs, null);
    }
    for (const value of [-2, 2 ** 53, '9223372036854775808', 'NaN', '1.5', true]) {
        const result = analyzeThreadDump(json([{ ...worker, cpuTime: value }]));
        assert.equal(result.status, 'partial');
        assert.equal(result.snapshots[0].parsedThreads[0].cpuMs, null);
    }
    const v1 = json([{ ...worker, tid: '42', cpuTime: '421' }], { formatVersion: undefined, processId: '4414' });
    assert.equal(parseThreadDump(v1)[0].cpuTimeNs, '421');
});

test('file CPU compares exact ns and individual observation times even across text/JSON encodings', () => {
    const first = ['4414', at('00.000000000'), '28-ea+26', '',
        '#42 "worker" <' + object + '> RUNNABLE cpuTime=9007199254740993000 ' + at('01.000000001'), ''].join('\n');
    const next = (cpuTime, end) => json([{ ...worker, cpuTime, time: at(end) }], { time: at('02.000000000') });
    const cpu = compare(first, next('9007199254740993001', '01.000000003'));
    assert.equal(cpu.cpuDeltaMs, 0.000001);
    assert.equal(cpu.cpuIntervalMs, 0.000002);
    assert.equal(cpu.cpuRatePercent, 50);
    assert.equal(cpu.cpuRateBasis, 'thread-observation');
    assert.equal(cpu.cpuIntervalQuality, 'estimated');
    assert.equal(compare(first, next('9007199254740992999', '03.000000003')).cpuDeltaStatus, 'counter-reset');
    const ordinary = compare(first, next('9007199255240993000', '02.000000001'));
    assert.equal(ordinary.cpuRatePercent, 50);
    assert.equal(ordinary.cpuIntervalMs, 1000);
    assert.equal(ordinary.cpuIntervalQuality, 'reliable');
});

test('file CPU cannot cross process or contradictory thread evidence; unusable clocks never imply precise rates', () => {
    const first = json([{ ...worker, cpuTime: 0 }]);
    for (const [record, metadata] of [
        [{}, { processId: 4415 }], [{}, { processId: undefined }],
        [{ threadObj: 'java.lang.Thread@1' }, {}], [{ tid: 43 }, {}],
    ]) {
        const second = json([{ ...worker, cpuTime: 1000, time: at('03.000'), ...record }], { time: at('02.000'), ...metadata });
        const current = compare(first, second);
        assert.equal(current.cpuRatePercent, null);
        assert.equal(current.cpuDeltaMs, null);
    }
    for (const sample of [time, at('00.000')]) {
        const current = compare(first, json([{ ...worker, time: sample, cpuTime: 1000 }], { time: at('02.000') }));
        assert.equal(current.cpuRatePercent, null);
        assert.equal(current.cpuDeltaStatus, 'interval-conflict');
    }
    const absent = compare(first, json([{ ...worker, time: undefined, cpuTime: 1000 }], { time: at('02.001') }));
    assert.equal(absent.cpuRateBasis, 'snapshot-time');
    assert.equal(absent.cpuIntervalQuality, 'estimated');
});
