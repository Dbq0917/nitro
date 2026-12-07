import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetShutdownRegistry,
  installShutdownSignals,
  prewarmShutdownAction,
  registerShutdownAction,
  registerShutdownSignalAction,
  runShutdownActions,
  unregisterShutdownAction,
} from "../../src/utils/shutdown.ts";

describe("shutdown registry", () => {
  afterEach(() => {
    _resetShutdownRegistry();
    vi.restoreAllMocks();
  });

  it("runs every registered action once, even when registered twice", async () => {
    const first = vi.fn();
    const second = vi.fn();

    // Same key: only the first registration is kept
    registerShutdownAction(first, { key: "module" });
    registerShutdownAction(second, { key: "module" });
    // Same function reference: a repeated import mounts it again but it stays a single action
    registerShutdownAction(first);
    registerShutdownAction(first);

    await runShutdownActions();

    expect(first).toHaveBeenCalledTimes(2);
    expect(second).not.toHaveBeenCalled();
  });

  it("runs all registered actions even when one fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = vi.fn();

    registerShutdownAction(() => {
      throw new Error("boom");
    });
    registerShutdownAction(after, { key: "after" });

    await expect(runShutdownActions()).resolves.toBeUndefined();

    expect(after).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
  });

  it("runs actions registered while a shutdown is already running in the same round", async () => {
    const events: string[] = [];
    let resolveFirst!: () => void;

    registerShutdownAction(
      () =>
        new Promise<void>((resolve) => {
          events.push("first:start");
          resolveFirst = () => {
            events.push("first:end");
            resolve();
          };
        }),
      { key: "first" }
    );

    const shutdown = runShutdownActions();
    await Promise.resolve();

    registerShutdownAction(() => events.push("late"), { key: "late" });
    resolveFirst();
    await shutdown;

    expect(events).toContain("first:end");
    expect(events).toContain("late");
  });

  it("prewarms a lazy singleton before shutdown and runs its cleanup once", async () => {
    const cleanup = vi.fn();
    const factory = vi.fn(() => cleanup);

    await prewarmShutdownAction(factory, "singleton");
    expect(factory).toHaveBeenCalledOnce();
    await prewarmShutdownAction(factory, "singleton");
    await runShutdownActions();

    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("does not run an action again on a second shutdown after it was unregistered", async () => {
    const action = vi.fn();

    registerShutdownAction(action, { key: "temp" });
    unregisterShutdownAction(action, { key: "temp" });
    await runShutdownActions();

    expect(action).not.toHaveBeenCalled();
  });

  it("passes the triggering signal to signal-aware actions", async () => {
    const seen: NodeJS.Signals[] = [];
    registerShutdownSignalAction(
      (signal) => {
        seen.push(signal);
      },
      { key: "sig" }
    );

    await runShutdownActions("SIGINT");
    expect(seen).toEqual(["SIGINT"]);
  });

  it("installs process signal handlers only once and runs actions on signal", async () => {
    const onSpy = vi.spyOn(process, "on");
    const action = vi.fn();
    registerShutdownAction(action, { key: "signal" });

    installShutdownSignals();
    installShutdownSignals();

    expect(onSpy).toHaveBeenCalledTimes(3);

    process.emit("SIGTERM", "SIGTERM");
    await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
  });

  it("reuses the running shutdown when a second signal arrives", async () => {
    const action = vi.fn();
    registerShutdownAction(action, { key: "once" });

    const first = runShutdownActions("SIGINT");
    const second = runShutdownActions("SIGTERM");
    await Promise.all([first, second]);

    expect(action).toHaveBeenCalledOnce();
    expect(first).toBe(second);
  });
});
