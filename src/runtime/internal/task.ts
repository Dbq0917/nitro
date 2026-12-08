import { Cron } from "croner";
import { HTTPError } from "h3";
import type {
  NitroShutdownContext,
  Task,
  TaskContext,
  TaskEvent,
  TaskPayload,
  TaskResult,
  TaskRunResponse,
  TaskStatus,
} from "nitro/types";
import { useNitroApp, useNitroHooks } from "./app.ts";
import {
  createTaskLockStore,
  taskLock as taskLockConfig,
  scheduledTasks,
  scheduleRunner,
  tasks,
} from "#nitro/virtual/tasks";
import {
  createTaskCoordinator,
  resolveTaskLockRuntimeConfig,
  type TaskCoordinator,
} from "./task-coordinator.ts";

/** @experimental */
export function defineTask<RT = unknown>(def: Task<RT>): Task<RT> {
  if (typeof def.run !== "function") {
    def.run = () => {
      throw new TypeError("Task must implement a `run` method!");
    };
  }
  return def;
}

const __runningTasks__: { [name: string]: Promise<TaskRunResponse<any>> | undefined } = {};
let __shutdownWaitUntil__: NitroShutdownContext["waitUntil"] | undefined;
let __taskCoordinator__: TaskCoordinator | undefined;

function getTaskCoordinator(): TaskCoordinator {
  if (__taskCoordinator__) {
    return __taskCoordinator__;
  }
  const config = resolveTaskLockRuntimeConfig(taskLockConfig);
  if (config.enabled) {
    const store = createTaskLockStore(config.storage);
    __taskCoordinator__ = createTaskCoordinator({
      store,
      shared: config.shared && store !== null,
      prefix: config.prefix,
      ttl: config.ttl,
      renewInterval: config.renewInterval,
    });
    return __taskCoordinator__;
  }
  __taskCoordinator__ = createTaskCoordinator({
    store: null,
    shared: false,
    prefix: config.prefix,
    ttl: config.ttl,
    renewInterval: config.renewInterval,
  });
  return __taskCoordinator__;
}

/** @experimental */
export async function runTask<RT = unknown>(
  name: string,
  {
    payload = {},
    context = {},
    trigger,
  }: {
    payload?: TaskPayload;
    context?: TaskContext;
    /** Source label used in the lease/status record (e.g. `"schedule"`, `"api"`). */
    trigger?: string;
  } = {}
): Promise<TaskRunResponse<RT>> {
  if (__runningTasks__[name]) {
    return __runningTasks__[name] as Promise<TaskRunResponse<RT>>;
  }

  if (!(name in tasks)) {
    throw new HTTPError({
      message: `Task \`${name}\` is not available!`,
      status: 404,
    });
  }

  if (!tasks[name].resolve) {
    throw new HTTPError({
      message: `Task \`${name}\` is not implemented!`,
      status: 501,
    });
  }

  const taskEvent: TaskEvent = { name, payload, context };
  const coordinator = getTaskCoordinator();
  const running = tasks[name]
    .resolve()
    .then((handler) =>
      coordinator.execute<RT>(
        name,
        () => (handler as Task<RT>).run(taskEvent),
        trigger ? { trigger } : undefined
      )
    );
  __runningTasks__[name] = running;
  __shutdownWaitUntil__?.(running.catch(() => {}));

  try {
    return await running;
  } finally {
    delete __runningTasks__[name];
  }
}

/**
 * Returns the separated running-lease and last-run status of one task.
 *
 * @experimental
 */
export async function getTaskStatus(name: string): Promise<TaskStatus> {
  return getTaskCoordinator().getStatus(name);
}

/**
 * Returns statuses for the given task names (defaults to every registered task
 * when called from the tasks list route).
 *
 * @experimental
 */
export async function getTasksStatus(names?: string[]): Promise<Record<string, TaskStatus>> {
  return getTaskCoordinator().getStatuses(names);
}

/**
 * Starts the Cron jobs of the scheduled tasks and returns a function that stops them.
 *
 * @experimental
 */
export function startScheduleRunner({
  waitUntil,
}: {
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
} = {}): () => void {
  const hooks = useNitroHooks();
  const cronJobs: Cron[] = [];
  const unhooks = [
    hooks.hook("shutdown", ({ waitUntil, signal }) => {
      stopCronJobs(cronJobs);
      __shutdownWaitUntil__ = waitUntil;
      waitUntil(Promise.allSettled(Object.values(__runningTasks__)));
      signal.addEventListener("abort", warnRunningTasks, { once: true });
    }),
  ];
  const stop = () => {
    stopCronJobs(cronJobs);
    for (const unhook of unhooks.splice(0)) {
      unhook();
    }
  };

  if (!scheduleRunner || !scheduledTasks || scheduledTasks.length === 0 || process.env.TEST) {
    return stop;
  }

  unhooks.push(hooks.hook("close", () => stopCronJobs(cronJobs)));

  for (const schedule of scheduledTasks) {
    cronJobs.push(
      new Cron(schedule.cron, async () => {
        try {
          await useNitroApp().ready;
        } catch {
          // Plugin initialization failed and was already reported
          return;
        }
        const payload: TaskPayload = {
          scheduledTime: Date.now(),
        };
        await Promise.all(
          schedule.tasks.map((name) =>
            runTask(name, {
              payload,
              context: { waitUntil },
              trigger: "schedule",
            }).catch((error) => {
              console.error(`Error while running scheduled task "${name}"`, error);
            })
          )
        );
      })
    );
  }

  return stop;
}

/** @experimental */
export function getCronTasks(cron: string): string[] {
  return (scheduledTasks || []).find((task) => task.cron === cron)?.tasks || [];
}

/** @experimental */
export async function runCronTasks(
  cron: string,
  ctx: { payload?: TaskPayload; context?: TaskContext }
): Promise<TaskResult[]> {
  await useNitroApp().ready;
  return Promise.all(getCronTasks(cron).map((name) => runTask(name, ctx)));
}

function stopCronJobs(cronJobs: Cron[]): void {
  for (const job of cronJobs.splice(0)) {
    try {
      job.stop();
    } catch (error) {
      console.error("Error while stopping scheduled task", error);
    }
  }
}

function warnRunningTasks(): void {
  const names = Object.keys(__runningTasks__).map((name) => `\`${name}\``);
  if (names.length > 0) {
    console.warn(`[nitro] Tasks still running after the shutdown timeout: ${names.join(", ")}`);
  }
}
