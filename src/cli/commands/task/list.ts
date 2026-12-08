import { defineCommand } from "citty";
import { consola } from "consola";
import { listTaskStatuses, listTasks, loadOptions } from "../../../builder.ts";
import { resolve } from "pathe";
import type { TaskStatus } from "nitro/types";

export default defineCommand({
  meta: {
    name: "list",
    description: "List available tasks (experimental)",
  },
  args: {
    dir: {
      type: "string",
      description: "project root directory",
    },
  },
  async run({ args }) {
    const cwd = resolve((args.dir || args.cwd || ".") as string);
    const options = await loadOptions({ rootDir: cwd }).catch(() => undefined);

    const runnerOptions = {
      cwd,
      buildDir: options?.buildDir || ".nitro",
    };
    const tasks = await listTasks(runnerOptions);
    const statuses: Record<string, TaskStatus> = await listTaskStatuses(runnerOptions).catch(
      () => ({})
    );
    for (const [name, task] of Object.entries(tasks)) {
      const status = statuses[name];
      const state = status?.running
        ? ` ● running since ${new Date(status.running.startedAt).toLocaleTimeString()}`
        : status?.lastRun
          ? ` · last ${status.lastRun.status} at ${new Date(status.lastRun.finishedAt).toLocaleTimeString()}`
          : "";
      consola.log(
        ` - \`${name}\`${task.meta?.description ? ` - ${task.meta.description}` : ""}${state}`
      );
    }
  },
});
