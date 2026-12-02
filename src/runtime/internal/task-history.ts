import type { TaskRun } from "nitro/types";
import { normalizeTaskHistory } from "./_task-history.ts";
import { useKV } from "./kv.ts";

export { normalizeTaskHistory };

/** Maximum number of completed runs kept per task. */
export const TASK_HISTORY_LIMIT = 100;

const HISTORY_KEY_PREFIX = "history:";

type TaskRunOutcome = {
  success: boolean;
  result?: unknown;
  error?: string;
};

const __runningRuns__ = new Map<string, TaskRun[]>();
const __taskHistory__ = new Map<string, TaskRun[]>();
const __historyQueues__ = new Map<string, Promise<unknown>>();
const __loadedHistories__ = new Set<string>();
const __loadingHistories__ = new Map<string, Promise<void>>();
let __taskHistoryStorage__: ReturnType<typeof useKV> | undefined;

/** Records the start of a task run in memory until it completes. */
export function beginTaskRun(name: string, start = Date.now()): TaskRun {
  const run: TaskRun = { name, start };
  const running = __runningRuns__.get(name) ?? [];
  running.push(run);
  __runningRuns__.set(name, running);
  return run;
}

/** Appends a completed run to the task history, in arrival order. */
export function finishTaskRun(run: TaskRun, outcome: TaskRunOutcome): Promise<void> {
  const running = __runningRuns__.get(run.name);
  if (running) {
    const index = running.indexOf(run);
    if (index >= 0) {
      running.splice(index, 1);
    }
    if (running.length === 0) {
      __runningRuns__.delete(run.name);
    }
  }

  const entry: TaskRun = {
    name: run.name,
    start: run.start,
    end: Date.now(),
    success: outcome.success,
  };
  if (outcome.success) {
    if (outcome.result !== undefined) {
      entry.result = outcome.result;
    }
  } else {
    entry.error = outcome.error ?? "Task failed";
  }
  return appendTaskHistory(run.name, entry);
}

/** Appends a completed run to a task's history. */
export function appendTaskHistory(name: string, run: TaskRun): Promise<void> {
  return enqueueHistory(name, async () => {
    await ensureTaskHistory(name);
    const history = __taskHistory__.get(name) ?? [];
    history.push({ ...run, name });
    trimTaskHistory(name);
    __taskHistory__.set(name, history);
    await persistTaskHistory(name);
  });
}

/** Returns the recent history of a task, including runs that are still in flight. */
export async function getTaskHistory(name: string): Promise<TaskRun[]> {
  await ensureTaskHistory(name);
  const running = __runningRuns__.get(name) ?? [];
  const completed = __taskHistory__.get(name) ?? [];
  const maxCompleted = Math.max(0, TASK_HISTORY_LIMIT - running.length);
  const recent = maxCompleted === 0 ? [] : completed.slice(-maxCompleted);
  return [...recent, ...running].map((run) => ({ ...run }));
}

/** Returns the recent history of every known task. */
export async function getAllTaskHistory(): Promise<Record<string, TaskRun[]>> {
  const names = new Set([...__taskHistory__.keys(), ...__runningRuns__.keys()]);
  try {
    for (const key of await getTaskHistoryStorage().getKeys(HISTORY_KEY_PREFIX)) {
      const name = key.slice(HISTORY_KEY_PREFIX.length);
      if (name) {
        names.add(name);
      }
    }
  } catch {
    // The in-memory history still answers when storage is unavailable.
  }

  const history: Record<string, TaskRun[]> = {};
  for (const name of names) {
    history[name] = await getTaskHistory(name);
  }
  return history;
}

function enqueueHistory(name: string, append: () => Promise<void>): Promise<void> {
  const previous = __historyQueues__.get(name) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(append);
  __historyQueues__.set(name, next);
  void next
    .finally(() => {
      if (__historyQueues__.get(name) === next) {
        __historyQueues__.delete(name);
      }
    })
    .catch(() => {});
  return next;
}

async function ensureTaskHistory(name: string): Promise<void> {
  if (__loadedHistories__.has(name)) {
    return;
  }

  let loading = __loadingHistories__.get(name);
  if (!loading) {
    loading = (async () => {
      let stored: unknown;
      try {
        stored = await getTaskHistoryStorage().getItem(HISTORY_KEY_PREFIX + name);
      } catch {
        stored = undefined;
      }

      const loaded = normalizeTaskHistory(stored, name);
      if (loaded.length === 0) {
        __loadedHistories__.add(name);
        return;
      }

      const current = __taskHistory__.get(name) ?? [];
      __taskHistory__.set(name, trimTaskRuns([...loaded, ...current], name));
      __loadedHistories__.add(name);
    })();
    __loadingHistories__.set(name, loading);
  }

  try {
    await loading;
  } finally {
    __loadingHistories__.delete(name);
  }
}

function trimTaskHistory(name: string): void {
  const history = __taskHistory__.get(name);
  if (!history) {
    return;
  }
  __taskHistory__.set(name, trimTaskRuns(history, name));
}

function trimTaskRuns(runs: TaskRun[], name: string): TaskRun[] {
  const running = __runningRuns__.get(name)?.length ?? 0;
  const maxCompleted = Math.max(0, TASK_HISTORY_LIMIT - running);
  return maxCompleted === 0 ? [] : runs.slice(-maxCompleted);
}

async function persistTaskHistory(name: string): Promise<void> {
  try {
    await getTaskHistoryStorage().setItem(
      HISTORY_KEY_PREFIX + name,
      __taskHistory__.get(name) ?? []
    );
  } catch (error) {
    console.warn(`[nitro] Failed to persist task history for \`${name}\`:`, error);
  }
}

function getTaskHistoryStorage(): ReturnType<typeof useKV> {
  return (__taskHistoryStorage__ ??= useKV("tasks"));
}
