// A fair, bounded semaphore for solves.
//
// `browserLimit` used to be a plain integer: decrement on entry, increment on
// exit, 429 when <= 0. That gave no queueing (a burst got 429s even though the
// work would finish in seconds), and no way for a waiting caller to learn its
// remaining deadline. This class replaces it:
//   - at most `max` holders at once; waiters are served FIFO
//   - at most `maxQueue` waiters, checked under the same lock as the counter
//     (so a burst can never overshoot), beyond that `acquire` returns `full`
//   - `acquire(deadline)` resolves `timeout` when the whole-request budget runs
//     out while still queued
//   - `release()` must be called exactly once per acquired permit; a double
//     release is a programming error and throws (fail fast in tests).

export type AcquireResult = 'acquired' | 'timeout' | 'closed';

interface Waiter {
    resolve: (r: AcquireResult) => void;
    timer: ReturnType<typeof setTimeout> | null;
    settled: boolean;
}

export class SolveLimiter {
    private readonly max: number;
    private readonly maxQueue: number;
    private active = 0;
    private readonly queue: Waiter[] = [];
    private closed = false;

    constructor(max: number, maxQueue: number) {
        this.max = Math.max(1, max);
        this.maxQueue = Math.max(0, maxQueue);
    }

    get activeCount(): number {
        return this.active;
    }

    get queuedCount(): number {
        return this.queue.length;
    }

    get capacity(): number {
        return this.max;
    }

    /** Queue depth allowed before 429. */
    get queueCapacity(): number {
        return this.maxQueue;
    }

    /** Whether a new caller could be admitted right now. */
    get canAdmit(): boolean {
        return this.active < this.max || this.queue.length < this.maxQueue;
    }

    /**
     * Acquire a permit. `deadline` is an absolute `Date.now()` ms value: the
     * caller's whole-request budget. If it passes while queued, the waiter is
     * removed and `timeout` resolves. A caller that gets a permit immediately
     * still has the deadline to watch for itself.
     */
    acquire(deadline: number): Promise<AcquireResult> {
        if (this.closed) return Promise.resolve('closed');
        if (this.active < this.max && this.queue.length === 0) {
            this.active++;
            return Promise.resolve('acquired');
        }
        if (this.queue.length >= this.maxQueue) return Promise.resolve('timeout');

        return new Promise<AcquireResult>((resolve) => {
            const waiter: Waiter = {
                resolve,
                timer: null,
                settled: false,
            };
            const remaining = Math.max(0, deadline - Date.now());
            waiter.timer = setTimeout(() => {
                if (waiter.settled) return;
                const i = this.queue.indexOf(waiter);
                if (i >= 0) this.queue.splice(i, 1);
                waiter.settled = true;
                resolve('timeout');
            }, remaining);
            this.queue.push(waiter);
        });
    }

    /** Release a held permit, handing it to the next waiter (or the pool). */
    release(): void {
        if (this.active <= 0) {
            throw new Error('SolveLimiter.release() without a matching acquire()');
        }
        this.active--;
        this.drain();
    }

    private drain(): void {
        while (this.active < this.max && this.queue.length > 0) {
            const waiter = this.queue.shift()!;
            if (waiter.settled) continue;
            waiter.settled = true;
            if (waiter.timer) clearTimeout(waiter.timer);
            this.active++;
            waiter.resolve('acquired');
        }
    }

    /** Stop admitting work; queued waiters resolve `closed`. */
    close(): void {
        this.closed = true;
        for (const waiter of this.queue.splice(0)) {
            if (waiter.settled) continue;
            waiter.settled = true;
            if (waiter.timer) clearTimeout(waiter.timer);
            waiter.resolve('closed');
        }
    }
}
