/**
 * Process-wide registry for graceful-shutdown (cleanup) actions.
 *
 * It centralizes the `SIGINT`/`SIGTERM` handling that used to be mounted separately by the
 * CLI and preview entry points, and guarantees that:
 *
 * - An action is mounted at most once, so a module imported twice does not clean up twice.
 * - Actions are identified by key (or by function identity), not by call site.
 * - Every registered action runs before the process exits, and one failure does not stop the others.
 * - Actions registered while a shutdown is already running join the current shutdown.
 * - Lazy singletons can be prewarmed, so their cleanup is registered before any shutdown starts.
 */

/** A cleanup action. */
export type ShutdownAction = () => unknown | Promise<unknown>;

/** A cleanup action that also receives the signal that triggered the shutdown. */
export type ShutdownSignalAction = (signal: NodeJS.Signals) => unknown | Promise<unknown>;

export interface ShutdownActionOptions {
  /** Stable identity: registering the same key twice keeps the first action. */
  key?: string;
}

type ActionIdentity = string | ShutdownAction | ShutdownSignalAction;

const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const actions = new Map<ActionIdentity, ShutdownAction>();
const signalActions = new Map<ActionIdentity, ShutdownSignalAction>();
const prewarmedKeys = new Set<string>();
let running: Promise<void> | undefined;
let lastSignal: NodeJS.Signals | undefined;
let signalsInstalled = false;

/**
 * Register a cleanup action. Duplicate registrations (same key, or the same function
 * reference) are ignored, so the action runs only once.
 */
export function registerShutdownAction(
  run: ShutdownAction,
  options: ShutdownActionOptions = {}
): void {
  const identity: ActionIdentity = options.key ?? run;
  if (actions.has(identity)) {
    return;
  }
  actions.set(identity, run);
}

/** Remove a previously registered action, by key or by function reference. */
export function unregisterShutdownAction(
  run: ShutdownAction,
  options: ShutdownActionOptions = {}
): void {
  actions.delete(options.key ?? run);
}

/**
 * Register a cleanup action that depends on the triggering signal (e.g. to pick an exit code).
 * Duplicate registrations (same key, or the same function reference) are ignored.
 */
export function registerShutdownSignalAction(
  run: ShutdownSignalAction,
  options: ShutdownActionOptions = {}
): void {
  const identity: ActionIdentity = options.key ?? run;
  if (signalActions.has(identity)) {
    return;
  }
  signalActions.set(identity, run);
}

/** Remove a signal-aware shutdown action, by key or by function reference. */
export function unregisterShutdownSignalAction(
  run: ShutdownSignalAction,
  options: ShutdownActionOptions = {}
): void {
  signalActions.delete(options.key ?? run);
}

/**
 * Eagerly initialize a lazy singleton and register its cleanup before a shutdown can start.
 * The factory runs immediately; the action it returns is mounted as a shutdown action.
 */
export async function prewarmShutdownAction(
  factory: () => ShutdownAction | Promise<ShutdownAction>,
  key?: string
): Promise<void> {
  if (key && prewarmedKeys.has(key)) {
    return;
  }
  if (key) {
    prewarmedKeys.add(key);
  }
  const cleanup = await factory();
  registerShutdownAction(cleanup, key ? { key } : undefined);
}

/** Run all registered shutdown actions exactly once (no-op if already running). */
export function runShutdownActions(signal?: NodeJS.Signals): Promise<void> {
  if (signal) {
    lastSignal = signal;
  }
  if (running) {
    return running;
  }
  running = drain()
    .catch((error) => console.error("[nitro] Error while running shutdown actions:", error))
    .finally(() => {
      running = undefined;
      lastSignal = undefined;
    });
  return running;
}

/**
 * Install the process `SIGINT`/`SIGTERM`/`SIGHUP` handlers that run the registered shutdown
 * actions. The handlers are installed only once for the whole process; they never call
 * `process.exit` themselves — callers that need to exit register an action for it.
 */
export function installShutdownSignals(): void {
  if (signalsInstalled) {
    return;
  }
  signalsInstalled = true;

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }

  function onSignal(signal: NodeJS.Signals): void {
    void runShutdownActions(signal);
  }
}

/** Clear the registry and its signal handlers. Intended for tests. */
export function _resetShutdownRegistry(): void {
  actions.clear();
  signalActions.clear();
  prewarmedKeys.clear();
  running = undefined;
  lastSignal = undefined;
  signalsInstalled = false;
  for (const signal of SHUTDOWN_SIGNALS) {
    process.removeAllListeners(signal);
  }
}

async function drain(): Promise<void> {
  do {
    const pending: ShutdownAction[] = [
      ...[...signalActions.values()].map((action) => () => action(lastSignal ?? "SIGTERM")),
      ...actions.values(),
    ];
    actions.clear();
    signalActions.clear();
    await Promise.all(pending.map(runAction));
  } while (actions.size > 0 || signalActions.size > 0);
}

async function runAction(action: ShutdownAction): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error("[nitro] Error while running a shutdown action:", error);
  }
}
