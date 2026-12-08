import type {
  TaskLastRun,
  TaskLockResolvedConfig,
  TaskResult,
  TaskRunLease,
  TaskRunResponse,
  TaskStatus,
} from "nitro/types";
import {
  DEFAULT_TASK_LOCK_PREFIX,
  DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS,
  DEFAULT_TASK_LOCK_TTL_MS,
  TaskLockManager,
  isTaskLeaseActive,
  positiveNumber,
  toTaskRunningInfo,
  type TaskLockManagerOptions,
} from "./task-lock.ts";

type MaybePromise<T> = T | Promise<T>;

export interface TaskCoordinatorOptions extends TaskLockManagerOptions {
  /**
   * Whether the injected store is a shared cross-instance backend.
   * `scope` is `"shared"` only when this is `true` and a store is present.
   */
  shared?: boolean;
}

/**
 * Coordinates task executions: lock acquisition, heartbeat lifecycle,
 * last-run records and separated status views.
 *
 * The in-process single-flight promise map lives in the task runner; this class
 * owns the per-task local run registry used by status queries.
 *
 * @experimental
 */
export class TaskCoordinator {
  readonly scope: TaskStatus["scope"];

  #manager: TaskLockManager;
  #now: () => number;
  #localRunning = new Map<string, TaskRunLease>();
  #localLastRun = new Map<string, TaskLastRun>();

  constructor(options: TaskCoordinatorOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.scope = options.shared === true && options.store ? "shared" : "process";
    this.#manager = new TaskLockManager(options);
  }

  /**
   * Runs `execute` while holding the task lock.
   *
   * - On claim: runs the task, renews the lease, records the outcome and releases
   *   the lock in `finally`. The task's own result is returned unchanged so the
   *   HTTP/CLI response shape stays backwards compatible.
   * - On contention: returns `{ status: "running", running }` immediately with
   *   the winner's lease; `execute` is never invoked.
   */
  async execute<RT>(
    name: string,
    execute: () => MaybePromise<TaskResult<RT>>,
    meta: { trigger?: string } = {}
  ): Promise<TaskRunResponse<RT>> {
    const acquisition = await this.#manager.acquire(name, meta);
    if (!acquisition.acquired) {
      return {
        status: "running",
        running: toTaskRunningInfo(acquisition.lease, this.#now()),
      };
    }

    const lease = acquisition.lease;
    this.#localRunning.set(name, lease);
    const stopHeartbeat = this.#manager.hasStore ? this.#manager.startHeartbeat(lease) : () => {};

    try {
      const result = await execute();
      const record = createLastRun(lease, meta.trigger, "succeeded", this.#now());
      this.#localLastRun.set(name, record);
      await this.#persistLastRun(record);
      return result;
    } catch (error) {
      const record = createLastRun(lease, meta.trigger, "failed", this.#now(), error);
      this.#localLastRun.set(name, record);
      await this.#persistLastRun(record);
      throw error;
    } finally {
      stopHeartbeat();
      this.#localRunning.delete(name);
      await this.#manager.release(lease);
    }
  }

  /** Returns the separated running/last-run status of one task. */
  async getStatus(name: string): Promise<TaskStatus> {
    const now = this.#now();
    const localLease = this.#localRunning.get(name) ?? null;

    let storeLease: TaskRunLease | null = null;
    if (this.scope === "shared") {
      storeLease = await this.#manager.readLease(name).catch(() => null);
      if (storeLease && !isTaskLeaseActive(storeLease, now)) {
        storeLease = null;
      }
    }

    const activeLease = storeLease ?? localLease;
    let lastRun = this.#localLastRun.get(name) ?? null;
    if (this.scope === "shared") {
      const storedRun = await this.#manager.readLastRun(name).catch(() => null);
      if (storedRun) {
        lastRun = storedRun;
      }
    }

    return {
      name,
      scope: this.scope,
      running: activeLease ? toTaskRunningInfo(activeLease, now) : null,
      lastRun,
    };
  }

  /** Returns statuses for the given names (or all locally known names). */
  async getStatuses(names?: string[]): Promise<Record<string, TaskStatus>> {
    const allNames = names ?? [...this.#localRunning.keys(), ...this.#localLastRun.keys()];
    const statuses = await Promise.all(
      allNames.map(async (name) => [name, await this.getStatus(name)] as const)
    );
    return Object.fromEntries(statuses);
  }

  /** Stops all heartbeats (e.g. on shutdown in tests). */
  stop(): void {
    this.#manager.stopHeartbeats();
  }

  async #persistLastRun(record: TaskLastRun): Promise<void> {
    if (this.scope !== "shared") {
      return;
    }
    try {
      await this.#manager.saveLastRun(record);
    } catch (error) {
      console.warn(`[nitro] Failed to persist last-run status for task "${record.name}":`, error);
    }
  }
}

/** Creates a {@link TaskCoordinator}. */
export function createTaskCoordinator(options?: TaskCoordinatorOptions): TaskCoordinator {
  return new TaskCoordinator(options);
}

/** Builds the resolved runtime config with defaults applied. */
export function resolveTaskLockRuntimeConfig(
  config: Partial<TaskLockResolvedConfig> | undefined
): TaskLockResolvedConfig {
  return {
    enabled: config?.enabled ?? true,
    shared: config?.shared ?? false,
    storage: config?.storage || "tasks",
    prefix: config?.prefix || DEFAULT_TASK_LOCK_PREFIX,
    ttl: positiveNumber(config?.ttl, DEFAULT_TASK_LOCK_TTL_MS),
    renewInterval: positiveNumber(config?.renewInterval, DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS),
  };
}

// --- internal helpers ---

function createLastRun(
  lease: TaskRunLease,
  trigger: string | undefined,
  status: TaskLastRun["status"],
  now: number,
  error?: unknown
): TaskLastRun {
  const record: TaskLastRun = {
    name: lease.name,
    status,
    ownerId: lease.ownerId,
    instanceId: lease.instanceId,
    startedAt: lease.startedAt,
    finishedAt: now,
    durationMs: Math.max(0, now - lease.startedAt),
  };
  if (lease.pid !== undefined) {
    record.pid = lease.pid;
  }
  const resolvedTrigger = trigger ?? lease.trigger;
  if (resolvedTrigger) {
    record.trigger = resolvedTrigger;
  }
  if (error !== undefined) {
    record.error = serializeError(error);
  }
  return record;
}

function serializeError(error: unknown): { name?: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  if (typeof error === "string") {
    return { message: error };
  }
  try {
    return { message: JSON.stringify(error) };
  } catch {
    return { message: String(error) };
  }
}
