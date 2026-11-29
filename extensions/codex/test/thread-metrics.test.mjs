import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readCapture } from '../src/captures.mjs';
import { analyzeThreads } from '../src/analysis.mjs';
import { comparisonSummary } from '../src/thread-metrics.mjs';
import { fileURLToPath } from 'node:url';
const fixture = name => fileURLToPath(new URL(`../../../frontend/test/tda/fixtures/${name}`, import.meta.url));

test('file dump measurements retain the reported counters, thread identity and observation interval', async () => {
    const capture = await readCapture(fileURLToPath(new URL('../../../testdata/thread-dumps/jdk28-file-cpu-sequence.txt', import.meta.url)));
    const { snapshots } = analyzeThreads([capture]);
    const first = snapshots.items[0].measurements.threads.items.find(t => t.name === 'example-cpu-worker');
    const second = comparisonSummary(snapshots.items[1]).measurements.threads.items.find(t => t.name === first.name);
    const lines = capture.text.split(/\r?\n/);
    assert.equal(first.cpu.percent, null);
    assert.equal(second.cpu.basis, 'thread-observation');
    for (const endpoint of [first.current, second.baseline, second.current]) {
        const header = lines[endpoint.range.startLine - 1];
        assert.equal(endpoint.format, 'hotspot-file-text');
        assert.equal(endpoint.cpuTimeNs, header.match(/cpuTime=(\d+)/)[1]);
        assert.equal(endpoint.cpuMs, Number(endpoint.cpuTimeNs) / 1e6);
        assert.equal(endpoint.threadObj, header.match(/<([^>]+)>/)[1]);
        assert.equal(endpoint.observationTime, header.split(' ').at(-1));
    }
    assert.equal(second.baseline.cpuTimeNs, first.current.cpuTimeNs);
    assert.ok(second.cpu.percent > 0);
    const json = await readCapture(fixture('runtime/jdk28-dump-to-file.json'));
    const inventory = analyzeThreads([json]).snapshots.items[0].threadInventory.items;
    const virtual = inventory.find(t => t.name === 'example-"quoted"-virtual');
    assert.equal(virtual.format, 'hotspot-file-json');
    assert.ok(virtual.threadObj);
    assert.equal(virtual.cpuTimeNs, null);
    assert.equal(virtual.cpuMs, null);
});

test('real series preserves allocation bounds and binds both endpoints to physical source ranges', async () => {
    const capture = await readCapture(fileURLToPath(new URL('../../../testdata/thread-dumps/real-java-all-3-snapshots.txt', import.meta.url)));
    const report = analyzeThreads([capture]);
    const snapshots = report.snapshots.items;
    assert.deepEqual(snapshots.map(s => [s.measurements.hotCpuThreads, s.measurements.hotAllocationThreads]), [[0, 0], [9, 3], [9, 2]]);
    assert.ok(snapshots[0].measurements.threads.items.every(t => t.cpu.percent === null && t.baseline === null));
    const churn = snapshots.slice(1).map(s => s.measurements.threads.items.find(t => t.name === 'scenario-allocation-churn-1'));
    assert.equal(churn[1].baseline.snapshotNumber, 2);
    assert.equal(churn[1].baseline.range.startLine, 1397);
    assert.equal(churn[1].current.snapshotNumber, 3);
    assert.equal(churn[1].current.range.startLine, 2239);
    assert.equal(churn[1].current.sha256, capture.sha256);
    assert.equal(churn[1].allocation.bytesPerSecond, null);
    assert.ok(churn[0].allocation.boundsBytesPerSecond.minimum / 2 ** 20 > 25.6);
    assert.ok(churn[1].allocation.boundsBytesPerSecond.minimum / 2 ** 20 > 3.5);
    assert.ok(churn[1].allocation.boundsBytesPerSecond.maximum / 2 ** 20 < 4.8);
    const retained = snapshots[2].measurements.threads.items.find(t => t.name === 'scenario-allocation-retained-growth');
    assert.equal(retained.allocation.boundsBytesPerSecond.minimum, 0);
    assert.ok(retained.allocation.boundsBytesPerSecond.maximum > 0, 'unchanged rounded counter is not proof of zero allocation');
});

test('single and incomplete captures retain unavailable measurements instead of fabricated zeroes', async () => {
    const report = analyzeThreads([await readCapture(fixture('unmapped-deadlock-participants.txt'))]);
    const metrics = report.snapshots.items[0].measurements;
    assert.equal(metrics.baselineSnapshotIndex, null);
    for (const t of metrics.threads.items) {
        assert.equal(t.cpu.percent, null);
        assert.equal(t.allocation.bytesPerSecond, null);
        assert.equal(t.allocation.boundsBytesPerSecond, null);
    }
});

test('ambiguous or replaced thread identities cannot acquire invented comparison rates', async () => {
    const report = analyzeThreads([await readCapture(fixture('cross-snapshot-identity.txt'))]);
    const rows = report.snapshots.items.flatMap(s => s.measurements.threads.items);
    const unmatched = rows.filter(t => t.identityStatus !== 'matched');
    assert.ok(unmatched.length > 0);
    for (const row of unmatched) {
        assert.equal(row.baseline, null);
        assert.equal(row.cpu.percent, null);
        assert.equal(row.allocation.bytesPerSecond, null);
        assert.equal(row.allocation.boundsBytesPerSecond, null);
    }
});


test('model comparison is compact without losing bounds, endpoint identity or omitted counts', async () => {
    const capture = await readCapture(fileURLToPath(new URL('../../../testdata/thread-dumps/real-java-all-3-snapshots.txt', import.meta.url)));
    const report = analyzeThreads([capture]);
    const compact = report.snapshots.items.map(comparisonSummary);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(report.snapshots.items.map(s => s.measurements)).length / 2);
    const row = compact[2].measurements.threads.items.find(t => t.name === 'scenario-allocation-churn-1');
    const original = report.snapshots.items[2].measurements.threads.items.find(t => t.sourceKey === row.sourceKey);
    assert.deepEqual(row.allocation.boundsBytesPerSecond, original.allocation.boundsBytesPerSecond);
    assert.equal(row.baseline.snapshotIndex, 1);
    assert.equal(row.current.snapshotIndex, 2);
    const list = compact[2].measurements.threads;
    assert.equal(list.shown + list.omitted, list.total);
});

test('Codex inventory and metric endpoints retain resolved Thread.join evidence', async () => {
    const capture = await readCapture(fileURLToPath(new URL('../../../testdata/thread-dumps/jdk28-thread-join.txt', import.meta.url)));
    const { snapshots } = analyzeThreads([capture]);
    const s = snapshots.items[0];
    const rows = s.threadInventory.items;
    const main = rows.find(t => t.name === 'main');
    const target = rows.find(t => t.sourceKey === main.threadJoin.targetSourceKey);
    assert.equal(main.threadJoin.status, 'resolved');
    assert.equal(main.threadJoin.targetJvmId, 23);
    assert.equal(main.threadJoin.targetObject, target.threadObj);
    assert.equal(target.threadJoin.targetJvmId, 25);
    assert.equal(rows.find(t => t.name === 'ordinary-object-wait').threadJoin, undefined);
    assert.deepEqual(s.measurements.threads.items.find(t => t.sourceKey === main.sourceKey).current.threadJoin, main.threadJoin);
});

test('Codex retains cumulative CPU but suppresses comparisons and baselines across contradictory runtime builds', async () => {
    const capture = await readCapture(fileURLToPath(new URL('../../../testdata/thread-dumps/jdk28-file-cpu-sequence.txt', import.meta.url)));
    const index = capture.text.lastIndexOf('28-beta+26-ea');
    // This is a deliberately modified synthetic capture; never reuse the real
    // capture's hash for the modified text.
    const text = capture.text.slice(0, index) + '28-beta+27-ea' + capture.text.slice(index + '28-beta+26-ea'.length);
    const changed = { ...capture, text, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
    const [first, second] = analyzeThreads([changed]).snapshots.items;
    const workerIn = snapshot => snapshot.measurements.threads.items.find(t => t.name === 'example-cpu-worker');
    assert.equal(workerIn(first).current.cpuTimeNs, '21998532');
    const worker = workerIn(second);
    assert.equal(worker.current.cpuTimeNs, '1530293750');
    assert.equal(worker.cpu.percent, null);
    assert.equal(worker.cpu.quality, 'conflicting');
    assert.equal(worker.cpu.status, 'identity-unavailable');
    assert.equal(worker.baseline, null);
    assert.notEqual(worker.seriesKey, workerIn(first).seriesKey);
});
