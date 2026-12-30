import { analyzeThreadDumpData } from '../../../frontend/assets/javautils/tda/analysis.js';
import { analyzeTlsLog } from '../../../frontend/assets/javautils/tls-parser.js';
import { MISSING_SERVER_CERTIFICATE_DIAGNOSTIC, TLS_KEY_EXCHANGE_MESSAGE, isTlsCorrelationAmbiguous } from '../../../frontend/assets/javautils/tls-core.js';
import { tlsObservedSequence } from '../../../frontend/assets/javautils/tls-sequence-model.js';
import { explainIssueSections } from '../../../frontend/assets/javautils/tls-explanations.js';
import { parseGcLog, analyzeGc } from '../../../frontend/assets/javautils/gc/parser.js';
import { sourceInfo } from './captures.mjs';
import { threadMeasurements, fileThreadFields } from './thread-metrics.mjs';
import { stackContext } from './stack-context.mjs';

export function page(items, offset = 0, limit = 10) {
    return { total: items.length, offset, limit, nextOffset: offset + limit < items.length ? offset + limit : null, items: items.slice(offset, offset + limit) };
}
const tally = values => values.reduce((result, value) => { result[value] = (result[value] || 0) + 1; return result; }, {});
const overview = captures => ({ schemaVersion: 1, sources: captures.map(sourceInfo), privacy: 'Parsed locally. Returned evidence is visible to the connected AI host; this is not offline AI.' });

export function analyzeThreads(captures, { offset = 0, limit = 10, includeCachedSnapshots = false } = {}) {
    const result = analyzeThreadDumpData(captures.map((c, i) => ({ id: `source:${i}`, name: c.name, label: c.name, text: c.text })));
    const rejected = result.sourceResults.filter(s => !s.accepted);
    if (!result.parsedDumps.length) throw new Error(`No supported thread snapshots. ${result.parserResult.warnings.join(' ')}`);
    const snapshots = result.parsedDumps.map((d, position) => {
        const source = captures[Number(d.sourceId.split(':')[1])];
        const threadsByKey = new Map(d.threads.map(t => [t.sourceKey, t]));
        const findThread = ref => threadsByKey.get(ref.sourceKey);
        const evidenceFor = t => Number.isInteger(t?.rawStartLine) && t.rawStartLine > 0
            && Number.isInteger(t.rawEndLine) && t.rawEndLine >= t.rawStartLine
            ? { startLine: d.sourceStartLine + t.rawStartLine - 1, endLine: d.sourceStartLine + t.rawEndLine - 1 } : null;
        const deadlocks = page(d.deadlocks.map(cycle => ({ id: cycle.id,
            participants: page(cycle.threads.map((ref, i) => {
                const thread = findThread(ref);
                return { id: ref.sourceKey || `unmapped:${i}`, name: ref.threadName, mappingStatus: ref.mappingStatus,
                    ownerId: ref.heldBySourceKey || null, ownerName: ref.heldBy, ownerMappingStatus: ref.heldByMappingStatus,
                    waitingLockId: ref.waitingLockId, waitingLockType: ref.waitingLockType,
                    // Only explicit ownership from the matched thread block, never cycle order.
                    heldLocks: page(thread?.heldLocks || [], 0, 40),
                    topFrame: thread?.topFrame || null, evidence: evidenceFor(thread) };
            }), 0, 40) })), 0, 20);
        const findings = d.smartAnalysis.findings.map(f => ({
            ...f,
            facts: page(f.facts || [], 0, 20), resourceIds: page(f.resourceIds || [], 0, 20),
            threads: page((f.threads || []).map(ref => {
                const t = findThread(ref);
                const lines = evidenceFor(t);
                return { ...ref, startLine: lines?.startLine ?? null, endLine: lines?.endLine ?? null, ...fileThreadFields(t) };
            }), 0, 20),
        }));
        // Keep ordinary threads inspectable even when no rule produces a finding.
        // This source-ordered list is independent of the bounded rate-leader list.
        const inventory = d.threads.slice(0, 200).map(t => ({ sourceKey: t.sourceKey, name: t.threadName,
            state: t.javaState || null, topFrame: t.topFrame || null, stackFrames: t.stackFrames,
            range: evidenceFor(t), ...fileThreadFields(t), stackContext: stackContext(t.stackLines, t.javaState) }));
        return { measurements: threadMeasurements(d, result.parsedDumps[position - 1], captures),
            threadInventory: { total: d.threads.length, shown: inventory.length, omitted: d.threads.length - inventory.length,
                items: inventory, selection: 'First 200 parsed thread records in source order; omitted records are not searched or displayed. Inspect the original capture for other records.' },
            threadSummary: { total: d.threads.length, withJavaState: d.threads.filter(t => t.javaState).length,
                withStackFrames: d.threads.filter(t => t.stackFrames > 0).length,
                headerOnlyVmThreads: d.diagnostics.headerOnlyVmThreads || 0 },
            index: d.index, sourcePath: source.path, sourceStartLine: d.sourceStartLine, deadlocks,
            collectionScope: d.collectionScope, parsingStatus: d.parsingStatus, diagnostics: d.diagnostics, runtime: d.runtime || null,
            snapshotTime: d.snapshotTime, threadCount: d.threads.length, states: tally(d.threads.map(t => t.javaState || 'UNKNOWN')),
            changes: d.threadChanges ? { baselineCount: d.threadChanges.baselineCount, newCount: d.threadChanges.newCount,
                endedCount: d.threadChanges.endedCount, changedCount: d.threadChanges.changedCount, endedStatus: d.threadChanges.endedStatus } : null,
            analysis: { ...d.smartAnalysis, findings: page(findings, 0, 20) } };
    });
    return { ...overview(captures), analyzer: 'threads', status: rejected.length ? 'partial' : result.parserResult.status,
        warnings: result.parserResult.warnings, sourceResults: result.sourceResults,
        snapshotCount: snapshots.length, findingCounts: tally(result.parsedDumps.flatMap(d => d.smartAnalysis.findings.map(f => f.severity))),
        findingCountScope: 'finding-category-occurrences-across-snapshots',
        deadlockObservations: { snapshotsWithCycles: snapshots.filter(s => s.analysis.deadlockSummary.cycles > 0).length,
            snapshotCount: snapshots.length, scope: 'snapshots-not-distinct-incidents' },
        snapshots: page(snapshots, offset, limit),
        // Private worker payload: keep ordinary reports small and bound cache memory.
        ...(includeCachedSnapshots ? { _cachedSnapshots: JSON.stringify(snapshots).length <= 2 * 1024 * 1024
            ? snapshots : snapshots.slice(offset, offset + limit) } : {}),
        limitations: ['Input order is preserved. Cross-snapshot rates require comparable process identity, counters and timestamps.',
            'No findings does not establish health. Read per-snapshot limitations and rejected sources.',
            'Evidence sublists are bounded and expose totals; use source ranges to inspect omitted details.'] };
}

export function analyzeTls(captures, { offset = 0, limit = 10 } = {}) {
    const result = analyzeTlsLog(captures[0].text, { sourceName: captures[0].name });
    if (result.status === 'unsupported') throw new Error(result.warnings.join(' '));
    const interactions = result.interactions.map(i => {
        const records = i.observedRecords || [];
        const last = records.at(-1);
        const boundaryLines = i.orphanBoundaryEvidence?.sourceLines || [];
        const evidence = records.filter(r => /fatal|exception|failed|failure|negotiated protocol/i.test(r.message)
            || TLS_KEY_EXCHANGE_MESSAGE.test(r.message)
            || boundaryLines.some(line => line >= r.sourceStart && line < r.sourceStart + r.bodyEnd - r.rawStart)
            // These are raw observations, not connection-attributed stages.
            || (isTlsCorrelationAmbiguous(i) && /^(?:Produced|Consuming) (?:client |server )?Finished handshake message\b/i.test(r.message))).map(r => ({
            startLine: r.sourceStart + r.prefixLength - 1, endLine: r.sourceStart + r.bodyEnd - r.rawStart - 1, message: r.message,
        }));
        if (i.failureEvidence.some(e => e.key === 'fatal_missing_server_certificate')) {
            const headers = new Set(evidence.map(e => e.startLine));
            for (const event of tlsObservedSequence(i)) {
                if (!headers.has(event.sourceLine) && MISSING_SERVER_CERTIFICATE_DIAGNOSTIC.test(event.title)) {
                    evidence.push({ startLine: event.sourceLine, endLine: event.sourceLine, message: event.title });
                }
            }
            evidence.sort((a, b) => a.startLine - b.startLine);
        }
        return { id: i.id, outcome: i.outcome, direction: i.direction, tlsVersion: i.tlsVersion,
            cipherSuite: i.cipherSuite, peerHost: i.peerHost, peerHostSource: i.peerHostSource,
            negotiation: i.negotiation,
            correlationQuality: i.correlationQuality, correlationWarnings: i.correlationWarnings,
            ...(i.orphanBoundaryEvidence ? { orphanBoundaryEvidence: i.orphanBoundaryEvidence } : {}),
            timeQuality: i.timeQuality, durationMs: i.durationMs, failureReason: i.failureReason,
            explanation: i.failureReason ? explainIssueSections(i.failureReason) : null,
            startLine: records[0]?.sourceStart ?? null,
            endLine: last ? last.sourceStart + last.rawEnd - last.rawStart - 1 : null,
            evidence: page(evidence, 0, 20) };
    });
    return { ...overview(captures), analyzer: 'tls', status: result.status, warnings: result.warnings,
        runtime: result.runtime,
        outcomes: tally(result.interactions.map(i => i.outcome)), interactions: page(interactions, offset, limit),
        limitations: ['An alert records an outcome, not necessarily the root cause. Preserve endpoint direction and correlation warnings.',
            'Interleaved records inside a source range may belong to other connections. A ClientHello or Finished alone does not establish final success.'] };
}

export function analyzeGarbageCollection(captures, { session: requestedSession, pauseBudgetMs = 200, offset = 0, limit = 10 } = {}) {
    const parsed = parseGcLog(captures[0].text);
    const session = requestedSession ?? parsed.sessions[0].id;
    if (!parsed.sessions.some(s => s.id === session)) throw new Error('Unknown JVM session. Use a session id returned in sessions.');
    const analysis = analyzeGc(parsed, { session, pauseBudgetMs });
    const eventsById = new Map(analysis.events.map(event => [event.id, event]));
    return { ...overview(captures), analyzer: 'gc', status: parsed.warnings.length ? 'partial' : 'success', warnings: parsed.warnings,
        sessions: parsed.sessions, selectedSession: session, pauseBudgetMs, stats: analysis.stats, jvmStops: analysis.stops,
        eventCount: analysis.events.length, eventKinds: tally(analysis.events.map(e => e.kind)),
        findings: page(analysis.findings.map(f => ({ ...f,
            event: eventsById.get(f.eventId) || null })), offset, limit),
        limitations: ['Metrics cover only the selected JVM session and recorded interval; inspect parser warnings for coverage gaps.',
            'The pause budget is a user threshold. Concurrent cycles and allocation stalls are not global stop-the-world pause time.',
            analysis.stops ? 'Pause stats cover GC pauses only. jvmStops covers every JVM stop, including the time threads needed to reach the safepoint; the log does not name a slow thread.'
                : 'The log has no safepoint lines, so JVM stops for other work than GC are not visible.',
            'Full GC or high heap occupancy does not prove a leak. Recorded capacity is not necessarily Xmx.'] };
}
