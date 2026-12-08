import type { TaskLastRun, TaskRunLease, TaskRunningInfo } from "nitro/types";

/** Default lease TTL: long enough to survive two missed heartbeats. */
export const DEFAULT_TASK_LOCK_TTL_MS = 135_000;

/** Default heartbeat cadence: a 15-minute run writes at most ~20 renewals. */
export const DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS = 45_000;

export const DEFAULT_TASK_LOCK_PREFIX = "_nitro/tasks";

/**
 * Minimal asynchronous key-value backend required by the lock manager.
 *
 * Any unstorage `Storage` (or a test double) satisfies this interface. Writes
 * are the only shared-storage operations counted by the renewal budget.
 *
 * @experimental
 */
export interface TaskLockStore {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, options?: { ttl?: number }): Promise<void>;
  remove(key: string): Promise<void>;
  /**
   * Optional atomic claim: set `value` only when the key is absent (or has
   * expired), resolving to `true` when this call claimed it. Stores that support
   * compare-and-set (e.g. Redis `SET NX`) should implement it to close the
   * simultaneous cold-start race; the manager falls back to read-check-write plus
   * post-write ownership verification otherwise.
   */
  setIfAbsent?(key: string, value: unknown, options?: { ttl?: number }): Promise<boolean>;
}

export interface TaskLeaseMeta {
  trigger?: string;
}

export interface TaskLockManagerOptions {
  /** Shared backend. When omitted/`null`, every acquisition is local (process-only). */
  store?: TaskLockStore | null;
  /** Key prefix (slashes/colons are normalized by the backend). */
  prefix?: string;
  /** Lease TTL in milliseconds. */
  ttl?: number;
  /** Heartbeat interval in milliseconds. */
  renewInterval?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Logger for best-effort cleanup failures. */
  logger?: { warn?: (...args: unknown[]) => void };
}

export type TaskAcquisition =
  | { acquired: true; lease: TaskRunLease }
  | { acquired: false; lease: TaskRunLease };

/**
 * Renewable, TTL-backed task lease manager over a shared key-value store.
 *
 * The lock key holds a JSON lease with a random owner token. Acquisition is a
 * read-check-write claim; renewals and releases are owner-checked so a stale
 * owner can never overwrite or delete a successor's lease. A killed owner stops
 * heartbeating and its key expires via the TTL (plus the absolute `expiresAt`
 * checked on every claim).
 *
 * @experimental
 */
export class TaskLockManager {
  readonly prefix: string;
  readonly ttlMs: number;
  readonly renewIntervalMs: number;
  readonly hasStore: boolean;

  #store: TaskLockStore | null;
  #now: () => number;
  #logger: TaskLockManagerOptions["logger"];
  #heartbeats = new Set<() => void>();

  constructor(options: TaskLockManagerOptions = {}) {
    this.#store = options.store ?? null;
    this.hasStore = this.#store !== null;
    this.prefix = normalizePrefix(options.prefix ?? DEFAULT_TASK_LOCK_PREFIX);
    this.ttlMs = positiveNumber(options.ttl, DEFAULT_TASK_LOCK_TTL_MS);
    this.renewIntervalMs = positiveNumber(
      options.renewInterval,
      DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS
    );
    this.#now = options.now ?? (() => Date.now());
    this.#logger = options.logger;
  }

  /** Builds the storage key for a lock (`kind: "lock"`) or last-run record (`kind: "run"`). */
  key(kind: "lock" | "run", name: string): string {
    return `${this.prefix}:${kind}:${encodeURIComponent(name)}`;
  }

  /**
   * Claims the task lock.
   *
   * Returns `acquired: false` with the active lease when another owner is
   * currently running; callers surface that lease as a truthful "running since"
   * result instead of throwing. Expired or missing leases are taken over.
   */
  async acquire(name: string, meta: TaskLeaseMeta = {}): Promise<TaskAcquisition> {
    const now = this.#now();
    if (!this.#store) {
      return { acquired: true, lease: createLease(name, meta, now, this.ttlMs) };
    }

    const key = this.key("lock", name);
    const existing = await this.#readLease(key);
    if (existing && isTaskLeaseActive(existing, now)) {
      return { acquired: false, lease: existing };
    }

    const lease = createLease(name, meta, now, this.ttlMs);

    if (this.#store.setIfAbsent) {
      const claimed = await this.#store.setIfAbsent(key, lease, { ttl: this.ttlMs });
      if (claimed) {
        return { acquired: true, lease };
      }
      const current = await this.#readLease(key);
      return { acquired: false, lease: current ?? lease };
    }

    await this.#store.set(key, lease, { ttl: this.ttlMs });
    // Verify the committed record in case a concurrent claim overwrote ours
    // during the read-check-write window; the last writer loses the claim.
    const committed = await this.#readLease(key);
    if (committed && committed.ownerId !== lease.ownerId) {
      return { acquired: false, lease: committed };
    }
    return { acquired: true, lease };
  }

  /**
   * Renews a lease by refreshing its heartbeat and TTL.
   *
   * Returns `false` when the caller no longer owns the lock (it expired and was
   * claimed by another owner); the heartbeat loop then stops itself.
   */
  async renew(lease: TaskRunLease): Promise<boolean> {
    if (!this.#store) {
      return true;
    }
    const key = this.key("lock", lease.name);
    const current = await this.#readLease(key);
    if (!current || current.ownerId !== lease.ownerId) {
      return false;
    }
    const now = this.#now();
    lease.heartbeatAt = now;
    lease.expiresAt = now + this.ttlMs;
    await this.#store.set(key, lease, { ttl: this.ttlMs });
    return true;
  }

  /**
   * Starts the chained heartbeat loop for an acquired lease.
   *
   * Uses a recursive timer scheduled after each successful renewal (never
   * overlapping), so a slow store cannot pile up writes. The returned stop
   * function is synchronous and cancels any pending tick; a renewal already in
   * flight may finish its single write, after which no further tick is scheduled.
   */
  startHeartbeat(lease: TaskRunLease): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      if (stopped) {
        return;
      }
      timer = setTimeout(() => {
        void tick();
      }, this.renewIntervalMs);
    };

    const tick = async () => {
      if (stopped) {
        return;
      }
      let owned = false;
      try {
        owned = await this.renew(lease);
      } catch (error) {
        this.#warn("task lock renewal failed", error);
        owned = true;
      }
      if (stopped || !owned) {
        return;
      }
      scheduleNext();
    };

    scheduleNext();
    const stop = () => {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      this.#heartbeats.delete(stop);
    };
    this.#heartbeats.add(stop);
    return stop;
  }

  /** Releases the lock only when the token still matches our lease. */
  async release(lease: TaskRunLease): Promise<void> {
    if (!this.#store) {
      return;
    }
    const key = this.key("lock", lease.name);
    try {
      const current = await this.#readLease(key);
      if (current && current.ownerId !== lease.ownerId) {
        return;
      }
      await this.#store.remove(key);
    } catch (error) {
      this.#warn("task lock release failed; the lease will expire via TTL", error);
    }
  }

  /** Reads the current lease of a task from shared storage (or `null`). */
  async readLease(name: string): Promise<TaskRunLease | null> {
    if (!this.#store) {
      return null;
    }
    return this.#readLease(this.key("lock", name));
  }

  /** Persists the most recent finished-run summary (one record per task). */
  async saveLastRun(record: TaskLastRun): Promise<void> {
    if (!this.#store) {
      return;
    }
    await this.#store.set(this.key("run", record.name), record);
  }

  /** Reads the most recent finished-run summary from shared storage. */
  async readLastRun(name: string): Promise<TaskLastRun | null> {
    if (!this.#store) {
      return null;
    }
    const value = await this.#store.get<unknown>(this.key("run", name));
    return isTaskLastRun(value) ? value : null;
  }

  /** Stops every heartbeat started by this manager (used on disposal/tests). */
  stopHeartbeats(): void {
    for (const stop of [...this.#heartbeats]) {
      stop();
    }
    this.#heartbeats.clear();
  }

  async #readLease(key: string): Promise<TaskRunLease | null> {
    const value = await this.#store?.get<unknown>(key);
    return isTaskRunLease(value) ? value : null;
  }

  #warn(message: string, error: unknown): void {
    if (this.#logger?.warn) {
      this.#logger.warn(`[nitro] ${message}`, error);
      return;
    }
    console.warn(`[nitro] ${message}:`, error);
  }
}

/** Creates a {@link TaskLockManager}. */
export function createTaskLockManager(options?: TaskLockManagerOptions): TaskLockManager {
  return new TaskLockManager(options);
}

/** Converts a stored lease into the display payload with start time and elapsed. */
export function toTaskRunningInfo(
  lease: TaskRunLease,
  nowMs: number = Date.now()
): TaskRunningInfo {
  return {
    ...lease,
    startedAtISO: new Date(lease.startedAt).toISOString(),
    elapsedMs: Math.max(0, nowMs - lease.startedAt),
  };
}

/** Whether a lease is still within its absolute expiry. */
export function isTaskLeaseActive(lease: TaskRunLease, nowMs: number = Date.now()): boolean {
  return Number.isFinite(lease.expiresAt) && lease.expiresAt > nowMs;
}

export function positiveNumber(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

// --- internal helpers ---

let cachedInstanceId: string | undefined;

function getInstanceId(): string {
  if (!cachedInstanceId) {
    cachedInstanceId = createRandomId();
  }
  return cachedInstanceId;
}

function createLease(
  name: string,
  meta: TaskLeaseMeta | undefined,
  now: number,
  ttlMs: number
): TaskRunLease {
  return {
    name,
    ownerId: createRandomId(),
    instanceId: getInstanceId(),
    pid: getPid(),
    trigger: meta?.trigger,
    startedAt: now,
    heartbeatAt: now,
    expiresAt: now + ttlMs,
  };
}

function createRandomId(): string {
  const cryptoGlobal = globalThis as { crypto?: { randomUUID?: () => string } };
  if (typeof cryptoGlobal.crypto?.randomUUID === "function") {
    return cryptoGlobal.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

function getPid(): number | undefined {
  const processGlobal = globalThis as { process?: { pid?: number } };
  return typeof processGlobal.process?.pid === "number" ? processGlobal.process.pid : undefined;
}

function normalizePrefix(prefix: string): string {
  return prefix
    .split(/[/\\:]/)
    .filter(Boolean)
    .join(":");
}

function isTaskRunLease(value: unknown): value is TaskRunLease {
  if (!value || typeof value !== "object") {
    return false;
  }
  const lease = value as Record<string, unknown>;
  return (
    typeof lease.name === "string" &&
    typeof lease.ownerId === "string" &&
    typeof lease.instanceId === "string" &&
    typeof lease.startedAt === "number" &&
    typeof lease.expiresAt === "number"
  );
}

function isTaskLastRun(value: unknown): value is TaskLastRun {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.name === "string" &&
    (record.status === "succeeded" || record.status === "failed") &&
    typeof record.finishedAt === "number"
  );
}
