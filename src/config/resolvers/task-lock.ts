import type { NitroOptions, TaskLockResolvedConfig } from "nitro/types";
import {
  DEFAULT_TASK_LOCK_PREFIX,
  DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS,
  DEFAULT_TASK_LOCK_TTL_MS,
} from "../../runtime/internal/task-lock.ts";
import { resolveKVMounts } from "../../utils/storage.ts";

/**
 * Drivers that only persist inside one process/browser/machine and therefore
 * cannot provide cross-instance mutual exclusion. A custom/unknown driver is
 * treated as shared because the user explicitly pointed `taskLock.storage` at it.
 */
const LOCAL_DRIVER_NAMES = new Set([
  "memory",
  "lru-cache",
  "lruCache",
  "fs",
  "fs-lite",
  "fsLite",
  "localstorage",
  "session-storage",
  "sessionStorage",
  "indexedb",
  "overlay",
]);

/**
 * Resolves the task coordination config injected into the runtime tasks virtual
 * module. Shared (remote/managed) KV mounts enable cross-instance locking;
 * local drivers or the absence of a mount keep the honest process-only scope.
 */
export function resolveTaskLockConfig(options: NitroOptions): TaskLockResolvedConfig {
  const user = options.taskLock ?? {};
  const enabled = user.enabled !== false;
  const storage = user.storage || "tasks";
  const prefix = user.prefix || DEFAULT_TASK_LOCK_PREFIX;
  const renewInterval = resolveMilliseconds(
    user.renewInterval,
    DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS,
    "taskLock.renewInterval"
  );
  const ttl = resolveMilliseconds(user.ttl, DEFAULT_TASK_LOCK_TTL_MS, "taskLock.ttl");

  if (ttl <= renewInterval) {
    throw new Error(
      [
        `Invalid \`taskLock.ttl\` (${ttl}ms): it must be greater than \`taskLock.renewInterval\` (${renewInterval}ms).`,
        "Use a TTL of at least 2-3 times the renewal interval so a few missed heartbeats cannot expire a live task lease.",
      ].join(" ")
    );
  }

  const mounts = resolveKVMounts({
    ...options,
    kv: options.kv ?? {},
    devStorage: options.devStorage ?? {},
  });
  const mount = mounts.find((entry) => entry.path === storage);
  const shared = Boolean(mount && !LOCAL_DRIVER_NAMES.has(mount.name));

  return { enabled, shared, storage, prefix, ttl, renewInterval };
}

function resolveMilliseconds(
  value: number | undefined,
  fallback: number,
  optionName: string
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `Invalid \`${optionName}\`: expected a positive number of milliseconds, received ${JSON.stringify(value)}.`
    );
  }
  return value;
}
