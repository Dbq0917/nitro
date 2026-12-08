import type { Nitro } from "nitro/types";
import { normalize } from "pathe";
import { resolveTaskLockConfig } from "../../config/resolvers/task-lock.ts";

export default function tasks(nitro: Nitro) {
  return {
    id: "#nitro/virtual/tasks",
    template: () => {
      const _scheduledTasks = Object.entries(nitro.options.scheduledTasks || {})
        .map(([cron, _tasks]) => {
          const tasks = (Array.isArray(_tasks) ? _tasks : [_tasks]).filter((name) => {
            if (!nitro.options.tasks[name]) {
              nitro.logger.warn(`Scheduled task \`${name}\` is not defined!`);
              return false;
            }
            return true;
          });
          return { cron, tasks };
        })
        .filter((e) => e.tasks.length > 0);
      const scheduledTasks: false | { cron: string; tasks: string[] }[] =
        _scheduledTasks.length > 0 ? _scheduledTasks : false;
      const taskLock = resolveTaskLockConfig(nitro.options);
      const lockStoreExport =
        taskLock.enabled && taskLock.shared
          ? /* js */ `export { createTaskLockKVStore as createTaskLockStore } from "#nitro/runtime/task-lock-kv";`
          : /* js */ `export const createTaskLockStore = () => null;`;

      return /* js */ `
export const scheduledTasks = ${JSON.stringify(scheduledTasks)};

export const scheduleRunner = ${nitro.options.scheduler.runner !== false};

export const taskLock = ${JSON.stringify(taskLock)};

${lockStoreExport}

export const tasks = {
  ${Object.entries(nitro.options.tasks)
    .map(
      ([name, task]) =>
        `"${name}": {
          meta: {
            description: ${JSON.stringify(task.description)},
          },
          resolve: ${
            task.handler
              ? /* js */ `() => import("${normalize(task.handler)}").then(r => r.default || r)`
              : "undefined"
          },
        }`
    )
    .join(",\n")}
};`;
    },
  };
}
