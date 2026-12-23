import { isLockAcquisitionPark } from './generic-classification.js';

// Parking on one of these means that the thread tries to take the lock.
const LOCK_TYPE = /^(?:a )?java\.util\.concurrent\.locks\.(?:ReentrantLock\$|ReentrantReadWriteLock\$|StampedLock$)/;

function lockKey(lock) {
    return String(lock?.lockId ?? '').trim().toLowerCase();
}

/**
 * The one rule for whether a wait competes for a lock, shared by all views of a
 * snapshot. Entering a monitor always does. A park does when the lock has an
 * observed or reported owner, or when it is recognizably a lock. Otherwise it
 * can be an idle pool worker, a latch or a condition, which nobody blocks.
 */
export function createContentionRule(threads) {
    const held = (threads || []).flatMap(thread => Array.isArray(thread?.heldLocks) ? thread.heldLocks : []);
    // Holding the monitor of an object does not keep anyone parked on that object.
    const ownedIds = new Set(held.filter(lock => lock?.kind !== 'monitor').map(lockKey));
    // Only exclusive locks are listed as owned, so the type is a lock everywhere in the snapshot.
    const ownableTypes = new Set(held.filter(lock => lock?.kind === 'ownable-synchronizer' && lock.lockType)
        .map(lock => lock.lockType));
    return (thread, lock) => {
        if (lock?.kind === 'monitor-enter') return true;
        if (lock?.kind !== 'synchronizer-park') return false;
        return ownedIds.has(lockKey(lock)) || lock.ownerJvmId != null
            || ownableTypes.has(lock.lockType) || LOCK_TYPE.test(lock.lockType || '')
            || isLockAcquisitionPark(thread);
    };
}
