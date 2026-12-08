type MaybePromise<T> = T | Promise<T>;

/** @experimental */
export interface TaskContext {}

/** @experimental */
export interface TaskPayload {
  [key: string]: unknown;
}

/** @experimental */
export interface TaskMeta {
  name?: string;
  description?: string;
}

/** @experimental */
export interface TaskEvent {
  name: string;
  payload: TaskPayload;
  context: TaskContext;
}

/** @experimental */
export interface TaskResult<RT = unknown> {
  result?: RT;
}

/** @experimental */
export interface Task<RT = unknown> {
  meta?: TaskMeta;
  run(event: TaskEvent): MaybePromise<TaskResult<RT>>;
}

/** @experimental */
export interface TaskRunnerOptions {
  cwd?: string;
  buildDir?: string;
  /**
   * Socket inactivity timeout in milliseconds for requests to the dev server.
   *
   * `listTasks()` defaults to 30 seconds, since the dev server answers it
   * immediately. `runTask()` has no default: the socket stays idle for as long
   * as the task runs, so a default would cap the task's own duration.
   */
  timeout?: number;
}

/**
 * Who owns a task run, used to tell contenders which instance is executing it.
 *
 * @experimental
 */
export interface TaskOwnerInfo {
  /** Unique token of the lease holder (generated per acquisition). */
  ownerId: string;
  /** Stable id of the Nitro process/worker instance (generated per process). */
  instanceId: string;
  /** Best-effort process id. Present on Node-like runtimes only. */
  pid?: number;
  /** How the run was triggered, when known (e.g. `"schedule"`, `"api"`, `"cli"`). */
  trigger?: string;
}

/**
 * A live task lease stored in the shared coordination storage while a task runs.
 *
 * The record is refreshed by a heartbeat and carries an absolute expiry, so a
 * machine killed mid-run stops renewing and the lease is reclaimed after the TTL.
 *
 * @experimental
 */
export interface TaskRunLease extends TaskOwnerInfo {
  /** Task name. */
  name: string;
  /** Epoch milliseconds when the winning run started. */
  startedAt: number;
  /** Epoch milliseconds of the last heartbeat renewal. */
  heartbeatAt: number;
  /** Epoch milliseconds when the current lease expires unless renewed. */
  expiresAt: number;
}

/**
 * `TaskRunLease` enriched with display-friendly fields for status responses.
 *
 * @experimental
 */
export interface TaskRunningInfo extends TaskRunLease {
  /** ISO 8601 string of {@link TaskRunLease.startedAt}. */
  startedAtISO: string;
  /** Milliseconds elapsed since {@link TaskRunLease.startedAt} at read time. */
  elapsedMs: number;
}

/**
 * Outcome of the most recent finished run of a task, kept separately from the
 * live lease so status queries can show "last run" and "currently running"
 * without mixing them.
 *
 * @experimental
 */
export interface TaskLastRun extends TaskOwnerInfo {
  /** Task name. */
  name: string;
  /** Final outcome of the run. */
  status: "succeeded" | "failed";
  /** Epoch milliseconds when the run started. */
  startedAt: number;
  /** Epoch milliseconds when the run finished. */
  finishedAt: number;
  /** Run duration in milliseconds. */
  durationMs: number;
  /** Serialized error for failed runs. */
  error?: { name?: string; message: string };
}

/**
 * Whether task coordination works across instances through shared storage, or
 * only inside the current process.
 *
 * - `"shared"`: a shared KV mount backs the leases, so concurrent triggers on
 *   different instances are mutually excluded.
 * - `"process"`: only the in-process single-flight deduplication is active;
 *   cross-instance exclusion is not provided.
 *
 * @experimental
 */
export type TaskLockScope = "shared" | "process";

/**
 * Separated view of a task's current and last execution.
 *
 * @experimental
 */
export interface TaskStatus {
  /** Task name. */
  name: string;
  /** Coordination scope actually in effect. */
  scope: TaskLockScope;
  /** The run currently holding the lease, or `null` when nothing is running. */
  running: TaskRunningInfo | null;
  /** The most recent completed run, or `null` when the task never finished. */
  lastRun: TaskLastRun | null;
}

/**
 * Return type of {@link runTask}.
 *
 * The success path keeps the historical `{ result }` shape. When another owner
 * already runs the same task (cross-instance lock contention), the call does not
 * start a second execution and instead returns `status: "running"` with the
 * truthful lease information (start time, owner, elapsed).
 *
 * @experimental
 */
export interface TaskRunResponse<RT = unknown> extends TaskResult<RT> {
  /**
   * `"running"` when the task was not executed because another owner holds the
   * lease. Absent (or `"completed"`) for the run that actually executed.
   */
  status?: "running" | "completed";
  /** Live lease info when `status === "running"`. */
  running?: TaskRunningInfo;
}

/**
 * Resolved task-lock configuration injected into the runtime through the
 * `#nitro/virtual/tasks` virtual module.
 *
 * @experimental
 */
export interface TaskLockResolvedConfig {
  /** Whether coordination is enabled (defaults to `true`). */
  enabled: boolean;
  /** Whether the configured storage mount is a shared (non-local) driver. */
  shared: boolean;
  /** KV base/mount used for lock and run records. */
  storage: string;
  /** Key prefix inside the storage base. */
  prefix: string;
  /** Lease time-to-live in milliseconds. */
  ttl: number;
  /** Heartbeat renewal interval in milliseconds. */
  renewInterval: number;
}

/**
 * User-facing configuration for task run coordination (mutual exclusion,
 * lease renewal and run status).
 *
 * Configure a shared KV mount (for example `kv: { tasks: { driver: "redis" } }`)
 * to get cross-instance locking. Without a shared mount, tasks keep working with
 * in-process deduplication only.
 *
 * @experimental
 */
export interface TaskLockConfig {
  /**
   * Enable task coordination.
   *
   * - `"auto"` (default): use the `tasks` KV mount for cross-instance locks when
   *   it is backed by a shared driver; otherwise fall back to process-only
   *   single-flight.
   * - `true`: enable coordination (uses the configured `storage` mount).
   * - `false`: disable the lock layer entirely; only in-process deduplication
   *   applies.
   *
   * @default "auto"
   */
  enabled?: boolean | "auto";
  /**
   * KV base (mount name) used for the lock and run records.
   *
   * The storage is accessed through `useKV(storage)`, so this must match a key
   * of the `kv` config (for example `"tasks"` with `kv: { tasks: { driver: "redis" } }`).
   *
   * @default "tasks"
   */
  storage?: string;
  /**
   * Key prefix inside the storage base.
   *
   * @default "_nitro/tasks"
   */
  prefix?: string;
  /**
   * Lease time-to-live in milliseconds. A killed owner stops renewing and its
   * lock is reclaimed after this duration.
   *
   * Must be greater than `renewInterval` (the default ratio is 3:1).
   *
   * @default 135000
   */
  ttl?: number;
  /**
   * Heartbeat renewal interval in milliseconds.
   *
   * The default (45s) keeps a 15-minute task under 30 shared-storage writes
   * including acquisition, heartbeats, history and release (≈23 writes).
   *
   * @default 45000
   */
  renewInterval?: number;
}
