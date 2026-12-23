import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../../assets/javautils/tda/analysis.js';
import { buildThreadDependencyGraph } from '../../../assets/javautils/tda/dependency-graph.js';
import { buildRawDumpModel } from '../../../assets/javautils/tda/raw-dump-model.js';

const testdata = join(import.meta.dirname, '../../../../testdata');
const captures = [
    ...readdirSync(join(testdata, 'thread-dumps')).filter(name => name.endsWith('.txt')).map(name => join(testdata, 'thread-dumps', name)),
    // Two vendors cover every checked-in Java release; the release decides the format.
    ...readdirSync(join(testdata, 'jvm-samples')).filter(name => /-(?:corretto|temurin)-\d+-all$/.test(name))
        .flatMap(name => readdirSync(join(testdata, 'jvm-samples', name)).filter(file => /^(?:classic-sequence|file).*\.(?:txt|json)$/.test(file))
            .map(file => join(testdata, 'jvm-samples', name, file))),
];
const ids = locks => [...new Set(locks.map(lock => lock.lockId.toLowerCase()))].sort();

test('the lock list, the evidence card, the graph and the raw dump agree on which locks are contended', () => {
    let contended = 0;
    for (const path of captures) {
        for (const dump of analyzeThreadDumpData(readFileSync(path, 'utf8')).parsedDumps) {
            const expected = ids(dump.contentionChains);
            const label = `${relative(testdata, path)} #${dump.index}`;
            const graph = buildThreadDependencyGraph(dump.threads, dump.deadlocks);
            const raw = buildRawDumpModel({ rawText: dump.rawText, threads: dump.threads });
            assert.deepEqual(ids(graph.lockNodes.filter(node => node.waiterIds.length && node.resourceKind !== 'class-initialization')), expected, `graph ${label}`);
            assert.deepEqual(ids([...raw.lockIndex.values()].filter(lock => lock.contendedWaiters.length)), expected, `raw dump ${label}`);
            assert.deepEqual(ids(dump.threads.flatMap(thread => thread.lockAssessment.observedContentions)), expected, `evidence card ${label}`);
            contended += expected.length;
        }
    }
    assert.ok(captures.length > 20 && contended > 50, `${captures.length} captures with ${contended} contended locks`);
});
