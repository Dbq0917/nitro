import { useKV } from "./kv.ts";
import type { TaskLockStore } from "./task-lock.ts";

/**
 * Adapts the Nitro KV layer (unstorage) to the {@link TaskLockStore} interface
 * used by the task lock manager.
 *
 * This module is wired into the tasks virtual module only when `taskLock`
 * resolves to a shared KV mount, so apps without shared storage never pull
 * `unstorage` into their task graph.
 *
 * @experimental
 */
export function createTaskLockKVStore(base: string): TaskLockStore {
  const kv = useKV(base);
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      return (await kv.getItem(key)) as T | null;
    },
    set(key: string, value: unknown, options?: { ttl?: number }): Promise<void> {
      return kv.setItem(
        key,
        value as Parameters<typeof kv.setItem>[1],
        options?.ttl ? { ttl: options.ttl } : undefined
      );
    },
    remove(key: string): Promise<void> {
      return kv.removeItem(key);
    },
  };
}
