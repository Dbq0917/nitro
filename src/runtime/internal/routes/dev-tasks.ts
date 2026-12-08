import { H3, type H3Event } from "h3";
import { getTasksStatus, getTaskStatus, runTask } from "../task.ts";

import { scheduledTasks, tasks } from "#nitro/virtual/tasks";

const taskHandler = async (event: H3Event) => {
  const name = event.context.params?.name;
  const body = (await event.req.json().catch(() => ({}))) as Record<string, unknown>;
  const payload = {
    ...Object.fromEntries(event.url.searchParams.entries()),
    ...((body.payload as Record<string, unknown>) ?? body),
  };
  return await runTask(name!, {
    context: {
      waitUntil: event.req.waitUntil,
      ...(event.req.runtime?.cloudflare && { cloudflare: event.req.runtime.cloudflare }),
    },
    payload,
    trigger: "api",
  });
};

const app: H3 = new H3()
  .get("/_nitro/tasks", async () => {
    const _tasks = await Promise.all(
      Object.entries(tasks).map(async ([name, task]) => {
        const _task = await task.resolve?.();
        return [name, { description: _task?.meta?.description }];
      })
    );
    const statuses = await getTasksStatus(Object.keys(tasks)).catch(() => ({}));
    return {
      tasks: Object.fromEntries(_tasks),
      scheduledTasks,
      statuses,
    };
  })
  .get("/_nitro/tasks/:name/status", async (event) => {
    const name = event.context.params?.name;
    return await getTaskStatus(name!);
  })
  .get("/_nitro/tasks/:name", taskHandler)
  .post("/_nitro/tasks/:name", taskHandler);

export default app;
