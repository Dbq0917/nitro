import type { TaskRun } from "nitro/types";

/**
 * Normalizes a stored history value. Old entries only carried `time` and
 * `success`; a single old entry is accepted as a one-item history.
 */
export function normalizeTaskHistory(value: unknown, name = ""): TaskRun[] {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      const run = normalizeTaskRun(entry, name);
      return run ? [run] : [];
    });
  }

  if (!isRecord(value)) {
    return [];
  }

  if (name && name in value) {
    return normalizeTaskHistory(value[name], name);
  }

  if (isTaskRun(value)) {
    const run = normalizeTaskRun(value, name);
    return run ? [run] : [];
  }

  for (const key of ["history", "runs", "entries"]) {
    if (key in value) {
      return normalizeTaskHistory(value[key], name);
    }
  }

  return Object.entries(value).flatMap(([entryName, entryValue]) =>
    normalizeTaskHistory(entryValue, name || entryName)
  );
}

function normalizeTaskRun(value: unknown, name: string): TaskRun | undefined {
  if (!isRecord(value)) {
    return;
  }

  const legacyTime = firstTime(value.time, value.timestamp, value.createdAt);
  const start = firstTime(value.start, value.startedAt, value.startTime, legacyTime);
  const end = firstTime(value.end, value.finishedAt, value.endedAt, value.finishTime, legacyTime);
  if (start === undefined && end === undefined) {
    return;
  }

  const run: TaskRun = {
    name: typeof value.name === "string" && value.name ? value.name : name,
    start: start ?? end!,
    end,
    success:
      typeof value.success === "boolean"
        ? value.success
        : typeof value.ok === "boolean"
          ? value.ok
          : undefined,
  };
  if ("result" in value) {
    run.result = value.result;
  }
  if (typeof value.error === "string") {
    run.error = value.error;
  }
  return run;
}

function isTaskRun(value: Record<string, unknown>): boolean {
  return [
    "start",
    "startedAt",
    "startTime",
    "end",
    "finishedAt",
    "endedAt",
    "finishTime",
    "time",
    "timestamp",
    "createdAt",
    "success",
    "ok",
    "result",
    "error",
    "name",
  ].some((key) => key in value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function firstTime(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (value instanceof Date) {
      return value.getTime();
    }
    if (typeof value === "string") {
      const numeric = Number(value);
      if (value.trim() && !Number.isNaN(numeric)) {
        return numeric;
      }
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    }
  }
}
