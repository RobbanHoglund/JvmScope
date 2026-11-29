/** Pure cross-snapshot metric analysis. This module has no DOM or D3 dependencies. */

import { ELAPSED_REGRESSION_REASON, threadComparisonInterval } from './time-quality.js';
import { cpuNanoseconds } from './dump-to-file.js';
import { runtimeBuildsConflict } from './snapshot-quality.js';

const RUNTIME_BUILD_CONFLICT_REASON = 'The reported JVM runtime builds differ; thread continuity, CPU and allocation comparisons are unavailable.';

function finiteNumber(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function intervalBetween(previousOccurrence, currentOccurrence, dumpsByIndex) {
    const previousDump = dumpsByIndex.get(previousOccurrence.dumpIndex);
    const currentDump = dumpsByIndex.get(currentOccurrence.dumpIndex);
    return threadComparisonInterval(previousDump, currentDump, previousOccurrence.thread, currentOccurrence.thread);
}

function cpuCounterDeltaMs(previous, current) {
    const before = cpuNanoseconds(previous.cpuTimeNs);
    const after = cpuNanoseconds(current.cpuTimeNs);
    if (before != null && after != null) {
        return Number(BigInt(after) - BigInt(before)) / 1_000_000;
    }
    const previousMs = finiteNumber(previous.cpuMs);
    const currentMs = finiteNumber(current.cpuMs);
    return previousMs == null || currentMs == null ? null : currentMs - previousMs;
}

function initializeThread(thread, status = 'first-occurrence', conflictReason = null) {
    const reason = conflictReason || (status === 'elapsed-counter-regressed' ? ELAPSED_REGRESSION_REASON : null);
    thread.cpuDeltaMs = null;
    thread.cpuIntervalMs = null;
    thread.cpuRatePercent = null;
    thread.cpuRateBasis = 'unavailable';
    thread.cpuDeltaStatus = status;
    thread.cpuIntervalQuality = reason ? 'conflicting' : 'unavailable';
    thread.cpuIntervalUncertaintyMs = null;
    thread.cpuIntervalReason = reason;
    thread.allocatedDeltaBytes = null;
    thread.allocationDeltaBounds = null;
    thread.allocationRateBounds = null;
    thread.allocationIntervalMs = null;
    thread.allocationRateBytesPerSecond = null;
    thread.allocationRateBasis = 'unavailable';
    thread.allocationDeltaStatus = status;
    thread.allocationIntervalQuality = reason ? 'conflicting' : 'unavailable';
    thread.allocationIntervalReason = reason;
}

/**
 * Adds CPU and allocated-byte counter deltas plus interval-normalized rates to
 * exact correlated series. Rates use the finer consistent interval source.
 * Conflicting clocks, counter resets and unavailable intervals are
 * reported independently and never guessed.
 */
export function annotateCpuRates(dumps, series) {
    const normalizedDumps = Array.isArray(dumps) ? dumps : [];
    const normalizedSeries = Array.isArray(series) ? series : [];
    const dumpsByIndex = new Map();
    normalizedDumps.forEach((dump, position) => {
        dumpsByIndex.set(dump?.index ?? position, dump);
        (dump?.threads || []).forEach((thread) => initializeThread(
            thread,
            thread?.seriesMatchReason === 'elapsed-counter-regressed' ? 'elapsed-counter-regressed'
                : thread?.seriesMatchReason === 'different-runtime-build' ? 'identity-unavailable'
                : thread?.seriesMatchStatus === 'ambiguous' ? 'identity-ambiguous' : 'first-occurrence',
            thread?.seriesMatchReason === 'different-runtime-build' ? RUNTIME_BUILD_CONFLICT_REASON : null,
        ));
    });

    const diagnostics = {
        deltasComputed: 0,
        ratesComputed: 0,
        countersReset: 0,
        countersMissing: 0,
        intervalsUnavailable: 0,
        allocationDeltasComputed: 0,
        allocationRatesComputed: 0,
        allocationCountersReset: 0,
        allocationCountersMissing: 0,
        allocationIntervalsUnavailable: 0,
    };

    for (const threadSeries of normalizedSeries) {
        const occurrences = [...(threadSeries?.occurrences || [])]
            .sort((a, b) => a.dumpIndex - b.dumpIndex);
        let cpuDeltaSamples = 0;
        let cpuRateSamples = 0;
        let totalCpuDeltaMs = 0;
        let ratedCpuDeltaMs = 0;
        let totalCpuIntervalMs = 0;
        let allocationDeltaSamples = 0;
        let allocationRateSamples = 0;
        let totalAllocatedDeltaBytes = 0;
        let ratedAllocatedDeltaBytes = 0;
        let totalAllocationIntervalMs = 0;

        for (let index = 1; index < occurrences.length; index += 1) {
            const previous = occurrences[index - 1];
            const current = occurrences[index];
            const thread = current.thread;
            const isAdjacent = current.dumpIndex === previous.dumpIndex + 1;
            const isExactContinuation = thread?.seriesMatchStatus === 'matched'
                && thread.previousSourceKey === previous.sourceKey;

            if (!isAdjacent || !isExactContinuation) {
                initializeThread(thread, isAdjacent ? 'identity-unavailable' : 'snapshot-gap');
                continue;
            }

            // Defend the shared counter model even if supplied with a stale
            // external series. A runtime build cannot change inside one live JVM.
            const previousDump = dumpsByIndex.get(previous.dumpIndex);
            const currentDump = dumpsByIndex.get(current.dumpIndex);
            if (runtimeBuildsConflict(previousDump, currentDump)) {
                initializeThread(thread, 'identity-unavailable', RUNTIME_BUILD_CONFLICT_REASON);
                continue;
            }
            if (previousDump?.correlationProcessSegment != null && currentDump?.correlationProcessSegment != null
                && previousDump.correlationProcessSegment !== currentDump.correlationProcessSegment) {
                initializeThread(thread, 'identity-unavailable');
                continue;
            }

            if (previous.thread.cpuTimeNs != null || thread.cpuTimeNs != null) {
                const before = previousDump?.processId;
                const after = currentDump?.processId;
                if (before == null || after == null || !/^\d+$/.test(before) || String(before) !== String(after)) {
                    initializeThread(thread, 'identity-unavailable');
                    continue;
                }
            }

            const interval = intervalBetween(previous, current, dumpsByIndex);
            // Also defend this shared model when called with externally correlated data.
            if (interval.continuity === 'conflicting') {
                initializeThread(thread, 'elapsed-counter-regressed');
                diagnostics.intervalsUnavailable += 1;
                diagnostics.allocationIntervalsUnavailable += 1;
                continue;
            }

            const cpuDeltaMs = cpuCounterDeltaMs(previous.thread, thread);
            if (cpuDeltaMs == null) {
                thread.cpuDeltaMs = null;
                thread.cpuIntervalMs = null;
                thread.cpuRatePercent = null;
                thread.cpuRateBasis = 'unavailable';
                thread.cpuDeltaStatus = 'counter-missing';
                diagnostics.countersMissing += 1;
            } else if (cpuDeltaMs < 0) {
                thread.cpuDeltaStatus = 'counter-reset';
                diagnostics.countersReset += 1;
            } else {
                thread.cpuDeltaMs = cpuDeltaMs;
                thread.cpuDeltaStatus = 'computed';
                diagnostics.deltasComputed += 1;
                cpuDeltaSamples += 1;
                totalCpuDeltaMs += cpuDeltaMs;
                thread.cpuIntervalMs = interval.intervalMs;
                thread.cpuRateBasis = interval.basis;
                thread.cpuIntervalQuality = interval.quality;
                thread.cpuIntervalUncertaintyMs = interval.uncertaintyMs;
                thread.cpuIntervalReason = interval.reason;
                if (interval.intervalMs == null) {
                    thread.cpuDeltaStatus = interval.quality === 'conflicting' ? 'interval-conflict' : 'interval-unavailable';
                    diagnostics.intervalsUnavailable += 1;
                } else {
                    thread.cpuRatePercent = Number(((cpuDeltaMs / interval.intervalMs) * 100).toFixed(6));
                    cpuRateSamples += 1;
                    ratedCpuDeltaMs += cpuDeltaMs;
                    totalCpuIntervalMs += interval.intervalMs;
                    diagnostics.ratesComputed += 1;
                }
            }

            const previousAllocatedBytes = finiteNumber(previous.thread?.allocatedBytes);
            const currentAllocatedBytes = finiteNumber(thread?.allocatedBytes);
            if (previousAllocatedBytes == null || currentAllocatedBytes == null) {
                thread.allocationDeltaStatus = 'counter-missing';
                diagnostics.allocationCountersMissing += 1;
            } else {
                const before = previous.thread.allocationCounterBounds ?? { minimum: previousAllocatedBytes, maximum: previousAllocatedBytes };
                const after = thread.allocationCounterBounds ?? { minimum: currentAllocatedBytes, maximum: currentAllocatedBytes };
                if (after.maximum < before.minimum) {
                    thread.allocationDeltaStatus = 'counter-reset';
                    diagnostics.allocationCountersReset += 1;
                    continue;
                }
                if (!Number.isSafeInteger(before.maximum) || !Number.isSafeInteger(after.maximum)) {
                    thread.allocationDeltaStatus = 'counter-missing';
                    diagnostics.allocationCountersMissing += 1;
                    continue;
                }
                const rounded = before.minimum !== before.maximum || after.minimum !== after.maximum;
                const delta = {
                    minimum: Math.max(0, after.minimum - before.maximum),
                    maximum: Math.max(0, after.maximum - before.minimum),
                };
                thread.allocationDeltaStatus = rounded ? 'bounded' : 'computed';
                thread.allocationIntervalMs = interval.intervalMs;
                thread.allocationRateBasis = interval.basis;
                thread.allocationIntervalQuality = interval.quality;
                thread.allocationIntervalReason = interval.reason;
                if (rounded) {
                    thread.allocationDeltaBounds = delta;
                } else {
                    thread.allocatedDeltaBytes = delta.minimum;
                    diagnostics.allocationDeltasComputed += 1;
                    allocationDeltaSamples += 1;
                    totalAllocatedDeltaBytes += delta.minimum;
                }
                if (interval.intervalMs == null) {
                    thread.allocationDeltaStatus = interval.quality === 'conflicting' ? 'interval-conflict' : 'interval-unavailable';
                    diagnostics.allocationIntervalsUnavailable += 1;
                } else if (rounded) {
                    // Widen the rate bounds for printed-clock resolution too.
                    const uncertainty = interval.uncertaintyMs || 0;
                    if (interval.intervalMs > uncertainty) {
                        thread.allocationRateBounds = {
                            minimum: delta.minimum * 1000 / (interval.intervalMs + uncertainty),
                            maximum: delta.maximum * 1000 / (interval.intervalMs - uncertainty),
                        };
                    }
                } else {
                    thread.allocationRateBytesPerSecond = Number((delta.minimum * 1000 / interval.intervalMs).toFixed(3));
                    allocationRateSamples += 1;
                    ratedAllocatedDeltaBytes += delta.minimum;
                    totalAllocationIntervalMs += interval.intervalMs;
                    diagnostics.allocationRatesComputed += 1;
                }
            }
        }

        threadSeries.cpuDeltaSamples = cpuDeltaSamples;
        threadSeries.cpuRateSamples = cpuRateSamples;
        threadSeries.totalCpuDeltaMs = cpuDeltaSamples ? totalCpuDeltaMs : null;
        threadSeries.totalCpuIntervalMs = cpuRateSamples ? totalCpuIntervalMs : null;
        threadSeries.averageCpuRatePercent = cpuRateSamples
            ? Number(((ratedCpuDeltaMs / totalCpuIntervalMs) * 100).toFixed(6))
            : null;
        threadSeries.allocationDeltaSamples = allocationDeltaSamples;
        threadSeries.allocationRateSamples = allocationRateSamples;
        threadSeries.totalAllocatedDeltaBytes = allocationDeltaSamples ? totalAllocatedDeltaBytes : null;
        threadSeries.totalAllocationIntervalMs = allocationRateSamples ? totalAllocationIntervalMs : null;
        threadSeries.averageAllocationRateBytesPerSecond = allocationRateSamples
            ? Number(((ratedAllocatedDeltaBytes * 1000) / totalAllocationIntervalMs).toFixed(3))
            : null;
    }

    return {
        dumps: normalizedDumps,
        series: normalizedSeries,
        diagnostics,
    };
}
