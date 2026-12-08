import { describe, expect, it, vi } from "vitest";
import { createTaskCoordinator } from "../../src/runtime/internal/task-coordinator.ts";
import { createTaskLockKVStore } from "../../src/runtime/internal/task-lock-kv.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createTaskLockKVStore", () => {
  it("coordinates two coordinators through the Nitro KV layer with serialized records", async () => {
    const store = createTaskLockKVStore("tasks");
    const first = createTaskCoordinator({ store, shared: true });
    const second = createTaskCoordinator({ store, shared: true });

    const blocker = deferred<{ result: string }>();
    const firstHandler = vi.fn(() => blocker.promise.then(() => ({ result: "first" })));
    const secondHandler = vi.fn(async () => ({ result: "second" }));

    const firstRun = first.execute("kv-migrate", firstHandler, { trigger: "schedule" });
    await vi.waitFor(() => expect(firstHandler).toHaveBeenCalledTimes(1));

    const contention = await second.execute("kv-migrate", secondHandler, {
      trigger: "backfill",
    });
    expect(secondHandler).not.toHaveBeenCalled();
    expect(contention.status).toBe("running");
    if (contention.status !== "running" || !contention.running) {
      throw new Error("expected running outcome");
    }
    expect(contention.running.name).toBe("kv-migrate");
    expect(contention.running.ownerId).toMatch(/^[0-9a-f-]{36}$/);

    const secondStatus = await second.getStatus("kv-migrate");
    expect(secondStatus.scope).toBe("shared");
    expect(secondStatus.running?.ownerId).toBe(contention.running.ownerId);
    expect(secondStatus.lastRun).toBeNull();

    blocker.resolve({ result: "first" });
    await expect(firstRun).resolves.toEqual({ result: "first" });

    const after = await second.getStatus("kv-migrate");
    expect(after.running).toBeNull();
    expect(after.lastRun).toMatchObject({
      name: "kv-migrate",
      status: "succeeded",
      trigger: "schedule",
    });

    // The lock key was released through the same KV adapter.
    expect(await store.get("_nitro:tasks:lock:kv-migrate")).toBeNull();
    expect(await store.get("_nitro:tasks:run:kv-migrate")).not.toBeNull();
  });
});
