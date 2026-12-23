import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeThreadDumpData } from '../../../assets/javautils/tda/analysis.js';

const samples = join(import.meta.dirname, '../../../../testdata/jvm-samples');
// JDK 9-11 print 'waiting to re-lock in wait()' for threads that only wait for a notification.
const captures = readdirSync(samples, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /-(?:9|10|11)-all$/.test(entry.name))
    .map(entry => join(samples, entry.name, 'classic-sequence.txt'))
    .map(path => { try { return [path, readFileSync(path, 'utf8')]; } catch { return null; } })
    .filter(entry => entry?.[1].includes('waiting to re-lock in wait()'));

test('idle JDK 9-11 threads in Object.wait() are not reported as blocked on a lock', () => {
    assert.ok(captures.length >= 15, `expected the JDK 9-11 captures, found ${captures.length}`);
    for (const [path, text] of captures) {
        for (const dump of analyzeThreadDumpData(text).parsedDumps) {
            for (const name of ['Finalizer', 'Common-Cleaner']) {
                const thread = dump.threads.find(candidate => candidate.threadName === name);
                assert.deepEqual(thread.waitingLocks.map(lock => lock.kind), ['monitor-wait'], `${path} ${name}`);
                assert.equal(thread.waitingToLock, null);
                assert.equal(thread.lockAssessment.tier, 'none');
            }
            // ThreadWorkload.java creates exactly these four contended locks.
            assert.deepEqual(dump.contentionChains.flatMap(chain => chain.owners.map(owner => owner.threadName)).sort(),
                ['matrix-deadlock-a', 'matrix-deadlock-b', 'matrix-lock-owner', 'matrix-monitor-owner'], path);
            assert.equal(dump.contentionChains.length, 4, path);
        }
    }
});
