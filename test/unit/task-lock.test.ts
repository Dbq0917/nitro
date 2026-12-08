import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TaskLockManager,
  isTaskLeaseActive,
  toTaskRunningInfo,
} from "../../src/runtime/internal/task-lock.ts";
import { createTaskCoordinator } from "../../src/runtime/internal/task-coordinator.ts";
import type { TaskLockStore } from "../../src/runtime/internal/task-lock.ts";

class CountingStore implements TaskLockStore {
  readonly data = new Map<string, unknown>();
  readonly ttlUntil = new Map<string, number>();
  gets = 0;
  sets = 0;
  removes = 0;
  setOptions: Array<{ ttl?: number }> = [];

  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  get writes(): number {
    return this.sets + this.removes;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    this.gets++;
    const expiresAt = this.ttlUntil.get(key);
    if (expiresAt !== undefined && expiresAt <= this.clock()) {
      this.data.delete(key);
      this.ttlUntil.delete(key);
      return null;
    }
    const value = this.data.get(key);
    return (value === undefined ? null : (structuredClone(value) as T)) ?? null;
  }

  async set(key: string, value: unknown, options?: { ttl?: number }): Promise<void> {
    this.sets++;
    this.setOptions.push(options ?? {});
    this.data.set(key, structuredClone(value));
    if (options?.ttl) {
      this.ttlUntil.set(key, this.clock() + options.ttl);
    } else {
      this.ttlUntil.delete(key);
    }
  }

  async remove(key: string): Promise<void> {
    this.removes++;
    this.data.delete(key);
    this.ttlUntil.delete(key);
  }

  keyFor(kind: "lock" | "run", name: string): string {
    return `_nitro:tasks:${kind}:${encodeURIComponent(name)}`;
  }
}

class CasStore implements TaskLockStore {
  readonly data = new Map<string, unknown>();
  readonly ttlUntil = new Map<string, number>();

  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const expiresAt = this.ttlUntil.get(key);
    if (expiresAt !== undefined && expiresAt <= this.clock()) {
      this.data.delete(key);
      this.ttlUntil.delete(key);
      return null;
    }
    return ((this.data.get(key) as T) ?? null) as T | null;
  }

  async set(key: string, value: unknown, options?: { ttl?: number }): Promise<void> {
    this.data.set(key, structuredClone(value));
    if (options?.ttl) {
      this.ttlUntil.set(key, this.clock() + options.ttl);
    }
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
    this.ttlUntil.delete(key);
  }

  async setIfAbsent(key: string, value: unknown, options?: { ttl?: number }): Promise<boolean> {
    const expiresAt = this.ttlUntil.get(key);
    const active = this.data.has(key) && (expiresAt === undefined || expiresAt > this.clock());
    if (active) {
      return false;
    }
    this.data.set(key, structuredClone(value));
    if (options?.ttl) {
      this.ttlUntil.set(key, this.clock() + options.ttl);
    } else {
      this.ttlUntil.delete(key);
    }
    return true;
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("TaskLockManager", () => {
  let now: number;
  let store: CountingStore;

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    now = 1_700_000_000_000;
    store = new CountingStore(() => now);
  });

  it("lets only the first claim run and gives the contender the active lease", async () => {
    const owner = new TaskLockManager({ store, now: () => now });
    const otherInstance = new TaskLockManager({ store, now: () => now });

    const first = await owner.acquire("db:migrate", { trigger: "schedule" });
    expect(first.acquired).toBe(true);
    if (!first.acquired) {
      throw new Error("first acquire should succeed");
    }
    expect(first.lease.name).toBe("db:migrate");
    expect(first.lease.trigger).toBe("schedule");
    expect(first.lease.startedAt).toBe(now);
    expect(first.lease.expiresAt).toBe(now + 135_000);
    expect(store.setOptions[0]?.ttl).toBe(135_000);

    const second = await otherInstance.acquire("db:migrate", { trigger: "api" });
    expect(second.acquired).toBe(false);
    if (second.acquired) {
      throw new Error("second acquire should be contended");
    }
    expect(second.lease.ownerId).toBe(first.lease.ownerId);
    expect(second.lease.instanceId).toBe(first.lease.instanceId);
    expect(second.lease.startedAt).toBe(first.lease.startedAt);
    expect(store.sets).toBe(1);

    const info = toTaskRunningInfo(second.lease, now + 12_500);
    expect(info.startedAtISO).toBe(new Date(now).toISOString());
    expect(info.elapsedMs).toBe(12_500);
    expect(isTaskLeaseActive(second.lease, now + 1000)).toBe(true);
    expect(isTaskLeaseActive(second.lease, now + 200_000)).toBe(false);
  });

  it("releases the lock and allows a new owner afterwards", async () => {
    const owner = new TaskLockManager({ store, now: () => now });
    const next = new TaskLockManager({ store, now: () => now });

    const acquisition = await owner.acquire("cleanup:temp");
    if (!acquisition.acquired) {
      throw new Error("acquire should succeed");
    }
    await owner.release(acquisition.lease);
    expect(store.removes).toBe(1);
    expect(store.data.has(store.keyFor("lock", "cleanup:temp"))).toBe(false);

    const reacquired = await next.acquire("cleanup:temp");
    expect(reacquired.acquired).toBe(true);
    if (reacquired.acquired) {
      expect(reacquired.lease.ownerId).not.toBe(acquisition.lease.ownerId);
    }
  });

  it("does not release or renew a successor lease after losing ownership", async () => {
    const oldOwner = new TaskLockManager({ store, ttl: 1_000, now: () => now });
    const successor = new TaskLockManager({ store, ttl: 1_000, now: () => now });

    const first = await oldOwner.acquire("migrate");
    if (!first.acquired) {
      throw new Error("first acquire should succeed");
    }

    // Simulate the old machine being killed: its heartbeat stops and TTL elapses.
    now += 1_001;
    const takeover = await successor.acquire("migrate");
    expect(takeover.acquired).toBe(true);
    if (!takeover.acquired) {
      throw new Error("takeover should succeed after expiry");
    }

    // The stale owner's cleanup must not delete the successor's lock.
    await oldOwner.release(first.lease);
    const current = await successor.readLease("migrate");
    expect(current?.ownerId).toBe(takeover.lease.ownerId);

    // A stale renewal is rejected by the owner token check.
    const renewed = await oldOwner.renew(first.lease);
    expect(renewed).toBe(false);
    const afterStaleRenew = await successor.readLease("migrate");
    expect(afterStaleRenew?.ownerId).toBe(takeover.lease.ownerId);
  });

  it("reclaims an expired lock of a killed owner without a heartbeat", async () => {
    const deadOwner = new TaskLockManager({ store, ttl: 30_000, now: () => now });
    const aliveOwner = new TaskLockManager({ store, ttl: 30_000, now: () => now });

    const dead = await deadOwner.acquire("hourly-cleanup");
    expect(dead.acquired).toBe(true);

    now += 30_001;
    const claimed = await aliveOwner.acquire("hourly-cleanup");
    expect(claimed.acquired).toBe(true);
    if (claimed.acquired) {
      expect(claimed.lease.startedAt).toBe(now);
    }
  });

  it("persists and reads the last-run record separately from the lease", async () => {
    const manager = new TaskLockManager({ store, now: () => now });
    await manager.saveLastRun({
      name: "migrate",
      status: "succeeded",
      ownerId: "owner-1",
      instanceId: "instance-1",
      startedAt: now,
      finishedAt: now + 42,
      durationMs: 42,
    });
    const record = await manager.readLastRun("migrate");
    expect(record).toMatchObject({ name: "migrate", status: "succeeded", durationMs: 42 });
    expect(await manager.readLease("migrate")).toBeNull();
  });
});

describe("TaskCoordinator", () => {
  let now: number;

  beforeEach(() => {
    now = 1_700_000_000_000;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the task once and returns the exact result shape on the winner", async () => {
    const store = new CountingStore(() => now);
    const coordinator = createTaskCoordinator({ store, shared: true, now: () => now });
    const run = vi.fn(async () => ({ result: { ok: true } }));

    const outcome = await coordinator.execute("demo", run, { trigger: "api" });

    expect(run).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ result: { ok: true } });
    expect("status" in outcome).toBe(false);

    const status = await coordinator.getStatus("demo");
    expect(status.scope).toBe("shared");
    expect(status.running).toBeNull();
    expect(status.lastRun).toMatchObject({
      name: "demo",
      status: "succeeded",
      trigger: "api",
    });
  });

  it("returns a truthful running result to a cross-instance contender and never runs it", async () => {
    const store = new CountingStore(() => now);
    const first = createTaskCoordinator({ store, shared: true, now: () => now });
    const second = createTaskCoordinator({ store, shared: true, now: () => now });

    const firstHandler = vi.fn(() => blocked.promise.then(() => ({ result: "first" })));
    const secondHandler = vi.fn(async () => ({ result: "second" }));
    const blocked = deferred<{ result: string }>();

    const firstRun = first.execute("db:migrate", firstHandler, { trigger: "schedule" });
    await vi.waitFor(() => expect(firstHandler).toHaveBeenCalledTimes(1));

    const contentionAt = now + 18_000;
    const contenderOutcome = await second.execute("db:migrate", secondHandler, {
      trigger: "backfill",
    });

    expect(secondHandler).not.toHaveBeenCalled();
    expect(contenderOutcome).toMatchObject({
      status: "running",
      running: {
        name: "db:migrate",
        startedAt: now,
        trigger: "schedule",
        elapsedMs: expect.any(Number),
        startedAtISO: expect.any(String),
      },
    });
    if (contenderOutcome.status !== "running" || !contenderOutcome.running) {
      throw new Error("expected a running outcome");
    }
    expect(contenderOutcome.running.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(contenderOutcome.running.startedAtISO)).toBe(now);

    const runningStatus = await second.getStatus("db:migrate");
    expect(runningStatus.running).not.toBeNull();
    expect(runningStatus.running?.ownerId).toBe(
      (await first.getStatus("db:migrate")).running?.ownerId
    );
    expect(runningStatus.lastRun).toBeNull();

    blocked.resolve({ result: "first" });
    await expect(firstRun).resolves.toEqual({ result: "first" });

    const finishedStatus = await first.getStatus("db:migrate");
    expect(finishedStatus.running).toBeNull();
    expect(finishedStatus.lastRun?.status).toBe("succeeded");
    expect(finishedStatus.lastRun?.durationMs).toBeGreaterThanOrEqual(0);

    const secondView = await second.getStatus("db:migrate");
    expect(secondView.running).toBeNull();
    expect(secondView.lastRun?.status).toBe("succeeded");
  });

  it("atomically claims a simultaneous cold start so only one handler runs", async () => {
    const store = new CasStore(() => now);
    const first = createTaskCoordinator({
      store,
      shared: true,
      now: () => now,
      renewInterval: 60_000,
    });
    const second = createTaskCoordinator({
      store,
      shared: true,
      now: () => now,
      renewInterval: 60_000,
    });

    const handlerA = vi.fn(async () => ({ result: "A" }));
    const handlerB = vi.fn(async () => ({ result: "B" }));

    const [outcomeA, outcomeB] = await Promise.all([
      first.execute("race", handlerA),
      second.execute("race", handlerB),
    ]);

    expect(handlerA.mock.calls.length + handlerB.mock.calls.length).toBe(1);

    const statuses = [outcomeA.status ?? "completed", outcomeB.status ?? "completed"].sort();
    expect(statuses).toEqual(["completed", "running"]);

    const runningOutcome =
      outcomeA.status === "running" ? outcomeA : outcomeB.status === "running" ? outcomeB : null;
    expect(runningOutcome?.running).toMatchObject({ name: "race" });
  });

  it("records a failed last run, releases the lease and rethrows", async () => {
    const store = new CountingStore(() => now);
    const coordinator = createTaskCoordinator({ store, shared: true, now: () => now });

    await expect(
      coordinator.execute("flaky", async () => {
        throw new Error("migration failed");
      })
    ).rejects.toThrow("migration failed");

    const status = await coordinator.getStatus("flaky");
    expect(status.running).toBeNull();
    expect(status.lastRun).toMatchObject({
      status: "failed",
      error: { name: "Error", message: "migration failed" },
    });
    expect(store.data.has(store.keyFor("lock", "flaky"))).toBe(false);
    expect(store.data.has(store.keyFor("run", "flaky"))).toBe(true);
  });

  it("works without a shared store in process scope and never claims cross-instance safety", async () => {
    const coordinator = createTaskCoordinator({ now: () => now });
    expect(coordinator.scope).toBe("process");

    const outcome = await coordinator.execute("local-task", async () => ({ result: 1 }));
    expect(outcome).toEqual({ result: 1 });

    const status = await coordinator.getStatus("local-task");
    expect(status.scope).toBe("process");
    expect(status.running).toBeNull();
    expect(status.lastRun).toMatchObject({ status: "succeeded" });

    const statuses = await coordinator.getStatuses(["local-task", "missing"]);
    expect(statuses["local-task"].lastRun).not.toBeNull();
    expect(statuses["missing"]).toEqual({
      name: "missing",
      scope: "process",
      running: null,
      lastRun: null,
    });
  });

  it("keeps a 15-minute task alive with at most 30 shared-storage writes", async () => {
    vi.useFakeTimers();
    const store = new CountingStore(() => Date.now());
    const coordinator = createTaskCoordinator({
      store,
      shared: true,
      ttl: 135_000,
      renewInterval: 45_000,
    });
    const taskBlock = deferred<{ result: string }>();
    const handler = vi.fn(() => taskBlock.promise.then(() => ({ result: "done" })));

    const run = coordinator.execute("long-migration", handler, { trigger: "schedule" });
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(1);

    // Advance almost the full 15 minutes; heartbeats fire every 45s.
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
    const writesAt14m59s = store.writes;
    expect(writesAt14m59s).toBeLessThanOrEqual(30);
    expect(store.sets).toBeGreaterThanOrEqual(19); // acquire + ~19 heartbeats

    taskBlock.resolve({ result: "done" });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(run).resolves.toEqual({ result: "done" });

    // acquire (1) + heartbeats (<=20) + last-run write (1) + release (1)
    expect(store.writes).toBeLessThanOrEqual(30);
    expect(handler).toHaveBeenCalledTimes(1);

    const status = await coordinator.getStatus("long-migration");
    expect(status.running).toBeNull();
    expect(status.lastRun?.status).toBe("succeeded");
  });

  it("stops heartbeats when the coordinator is disposed", async () => {
    vi.useFakeTimers();
    const store = new CountingStore(() => Date.now());
    const manager = new TaskLockManager({
      store,
      ttl: 10_000,
      renewInterval: 1_000,
    });
    const acquisition = await manager.acquire("heartbeat");
    if (!acquisition.acquired) {
      throw new Error("acquire should succeed");
    }
    const stop = manager.startHeartbeat(acquisition.lease);
    await vi.advanceTimersByTimeAsync(3_500);
    const renewalsBeforeStop = store.sets;
    expect(renewalsBeforeStop).toBeGreaterThan(1);

    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.sets).toBe(renewalsBeforeStop);

    manager.stopHeartbeats();
    vi.useRealTimers();
  });
});
