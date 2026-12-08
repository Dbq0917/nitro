import "./_runtime_warn.ts";
import type { Task, TaskLockResolvedConfig, TaskMeta } from "nitro/types";
import type { TaskLockStore } from "../internal/task-lock.ts";

export const tasks: Record<string, { resolve?: () => Promise<Task>; meta: TaskMeta }> = {};

export const scheduledTasks: false | { cron: string; tasks: string[] }[] = [];

export const scheduleRunner: boolean = true;

export const taskLock: TaskLockResolvedConfig = {
  enabled: true,
  shared: false,
  storage: "tasks",
  prefix: "_nitro/tasks",
  ttl: 135_000,
  renewInterval: 45_000,
};

export function createTaskLockStore(_storage?: string): TaskLockStore | null {
  return null;
}
