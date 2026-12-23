/**
 * Compares the locks of one thread in two adjacent snapshots.
 *
 * Classic dumps identify a lock by its heap address, and garbage collection
 * moves objects. A new address is therefore no evidence of another lock, unless
 * some thread shows that the address still belongs to the same object. File
 * dumps print identity hashes instead, which never change.
 */
function isHeapAddress(lock) {
    return /^0x[0-9a-f]+$/i.test(String(lock?.lockId ?? '').trim());
}

function lockKey(lock) {
    return `${String(lock?.lockId ?? '').trim().toLowerCase()}|${String(lock?.lockType ?? '').trim()}`;
}

function locksByKey(locks) {
    return new Map((locks || []).filter(lock => String(lock?.lockId ?? '').trim()).map(lock => [lockKey(lock), lock]));
}

function allLocks(thread) {
    return locksByKey([...(thread?.heldLocks || []), ...(thread?.waitingLocks || [])]);
}

/** Returns a comparison of lock lists for two adjacent snapshots. */
export function createLockComparison(previousThreads, currentThreads) {
    const previousBySourceKey = new Map((previousThreads || []).map(thread => [thread.sourceKey, thread]));
    // A thread that lists the same address twice shows that this lock has not moved.
    const unmoved = new Set();
    for (const thread of currentThreads || []) {
        const previous = thread.seriesMatchStatus === 'matched' && previousBySourceKey.get(thread.previousSourceKey);
        if (!previous) continue;
        const before = allLocks(previous);
        for (const key of allLocks(thread).keys()) if (before.has(key)) unmoved.add(key);
    }

    return (previousLocks, currentLocks) => {
        const before = locksByKey(previousLocks);
        const after = locksByKey(currentLocks);
        const kept = [...after].filter(([key]) => before.has(key)).map(([, lock]) => lock);
        const removed = [...before].filter(([key]) => !after.has(key));
        const added = [];
        const relocated = [];
        for (const [key, lock] of after) {
            if (before.has(key)) continue;
            const index = isHeapAddress(lock) && !unmoved.has(key)
                ? removed.findIndex(([oldKey, old]) => isHeapAddress(old) && !unmoved.has(oldKey) && old.lockType === lock.lockType)
                : -1;
            if (index < 0) added.push(lock);
            else relocated.push({ previous: removed.splice(index, 1)[0][1], current: lock });
        }
        return { kept, added, removed: removed.map(([, lock]) => lock), relocated };
    };
}
