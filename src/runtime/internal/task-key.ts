import type { TaskContext, TaskPayload } from "nitro/types";

/**
 * Builds the dedup key for a task invocation: the task name plus a stable
 * canonical digest of its payload and context.
 *
 * Equal data produces the same key regardless of object key insertion order,
 * while different payloads or context values get distinct keys. Runtime-only
 * handles such as the per-request `waitUntil` function carry no serializable
 * data and are normalized away instead of splitting equivalent calls.
 */
export function getTaskRunKey(name: string, payload: TaskPayload, context: TaskContext): string {
  return `${name}\u0000${stableStringify({ payload, context })}`;
}

function stableStringify(value: unknown, seen?: WeakSet<object>): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return JSON.stringify(`bigint:${value.toString()}`);
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return "undefined";
  }
  if (typeof value !== "object") {
    return "null";
  }

  const object = value as object;
  if (seen?.has(object)) {
    return "null";
  }
  const nextSeen = seen ?? new WeakSet<object>();
  nextSeen.add(object);

  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const serialized = stableStringify(item, nextSeen);
      return serialized === "undefined" ? "null" : serialized;
    });
    return `[${items.join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => [key, record[key]] as const)
    .filter(([, item]) => {
      const itemType = typeof item;
      return item !== undefined && itemType !== "function" && itemType !== "symbol";
    })
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item, nextSeen)}`);
  return `{${entries.join(",")}}`;
}
