import { describe, expect, it } from "vitest";
import { resolveTaskLockConfig } from "../../src/config/resolvers/task-lock.ts";
import {
  DEFAULT_TASK_LOCK_PREFIX,
  DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS,
  DEFAULT_TASK_LOCK_TTL_MS,
} from "../../src/runtime/internal/task-lock.ts";
import type { NitroOptions } from "nitro/types";

function options(overrides: Partial<NitroOptions> = {}): NitroOptions {
  return {
    rootDir: process.cwd(),
    kv: {},
    devStorage: {},
    taskLock: {},
    ...overrides,
  } as NitroOptions;
}

describe("resolveTaskLockConfig", () => {
  it("applies the budget-safe defaults with process scope", () => {
    expect(resolveTaskLockConfig(options())).toEqual({
      enabled: true,
      shared: false,
      storage: "tasks",
      prefix: DEFAULT_TASK_LOCK_PREFIX,
      ttl: DEFAULT_TASK_LOCK_TTL_MS,
      renewInterval: DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS,
    });
    // A 15-minute run stays under the 30-write shared-storage budget.
    const renewals = Math.ceil((15 * 60_000) / DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS);
    expect(1 + renewals + 1 + 1).toBeLessThanOrEqual(30);
    expect(DEFAULT_TASK_LOCK_TTL_MS).toBeGreaterThan(DEFAULT_TASK_LOCK_RENEW_INTERVAL_MS * 2);
  });

  it("detects a shared driver on the default `tasks` mount", () => {
    const resolved = resolveTaskLockConfig(
      options({ kv: { tasks: { driver: "redis", host: "redis.example.com" } } })
    );
    expect(resolved.storage).toBe("tasks");
    expect(resolved.shared).toBe(true);
  });

  it("treats local drivers as process-only even on the tasks mount", () => {
    for (const driver of ["memory", "lru-cache", "fs", "fs-lite", "localstorage"]) {
      const resolved = resolveTaskLockConfig(
        options({ kv: { tasks: { driver, base: "./.data/tasks" } } })
      );
      expect(resolved.shared, driver).toBe(false);
    }
  });

  it("honours a custom storage base and shared driver", () => {
    const resolved = resolveTaskLockConfig(
      options({
        taskLock: { storage: "locks", prefix: "app:task-lock", ttl: 60_000, renewInterval: 15_000 },
        kv: { locks: { driver: "upstash", url: "https://example.upstash.io" } },
      })
    );
    expect(resolved).toMatchObject({
      storage: "locks",
      prefix: "app:task-lock",
      ttl: 60_000,
      renewInterval: 15_000,
      shared: true,
    });
  });

  it("uses the dev storage override when resolving mounts in dev", () => {
    const resolved = resolveTaskLockConfig(
      options({
        dev: true,
        kv: { tasks: { driver: "redis", host: "prod" } },
        devStorage: { tasks: { driver: "memory" } },
      })
    );
    expect(resolved.shared).toBe(false);
  });

  it("disables coordination when `enabled` is false", () => {
    const resolved = resolveTaskLockConfig(options({ taskLock: { enabled: false } }));
    expect(resolved.enabled).toBe(false);
  });

  it("rejects a TTL that is not greater than the renewal interval", () => {
    expect(() =>
      resolveTaskLockConfig(options({ taskLock: { ttl: 10_000, renewInterval: 10_000 } }))
    ).toThrow(/taskLock\.ttl/);
    expect(() =>
      resolveTaskLockConfig(options({ taskLock: { ttl: 5_000, renewInterval: 10_000 } }))
    ).toThrow(/taskLock\.ttl/);
  });

  it("rejects non-positive timing values", () => {
    expect(() => resolveTaskLockConfig(options({ taskLock: { renewInterval: 0 } }))).toThrow(
      /taskLock\.renewInterval/
    );
    expect(() => resolveTaskLockConfig(options({ taskLock: { ttl: -1 } }))).toThrow(
      /taskLock\.ttl/
    );
  });
});
