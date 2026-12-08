import { defineCommand } from "citty";
import { consola } from "consola";
import { getTaskStatus, listTaskStatuses, loadOptions } from "../../../builder.ts";
import { resolve } from "pathe";
import type { TaskStatus } from "nitro/types";

export default defineCommand({
  meta: {
    name: "status",
    description: "Show the running and last-run status of task(s) (experimental)",
  },
  args: {
    name: {
      type: "positional",
      description: "task name (omit to show every task)",
      required: false,
    },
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

    try {
      if (args.name) {
        printStatus(await getTaskStatus(args.name as string, runnerOptions));
        return;
      }
      const statuses = await listTaskStatuses(runnerOptions);
      const entries = Object.entries(statuses);
      if (entries.length === 0) {
        consola.info("No task status available. Is the dev server running?");
        return;
      }
      for (const [name, status] of entries) {
        printStatus(status, name);
      }
    } catch (error) {
      consola.error(`Failed to read task status: ${error}`);
      process.exit(1); // eslint-disable-line unicorn/no-process-exit
    }
  },
});

function printStatus(status: TaskStatus, fallbackName?: string): void {
  const name = status.name || fallbackName || "unknown";
  consola.log("");
  consola.info(`Task \`${name}\` [scope: ${status.scope}]`);
  if (status.running) {
    const running = status.running;
    consola.log(
      `  ● running since ${new Date(running.startedAt).toLocaleString()} (${Math.round(
        running.elapsedMs / 1000
      )}s elapsed)${running.trigger ? `, trigger: ${running.trigger}` : ""}, owner: ${running.ownerId.slice(0, 8)}`
    );
  } else {
    consola.log("  ○ not running");
  }
  if (status.lastRun) {
    const last = status.lastRun;
    const outcome = last.status === "succeeded" ? "succeeded" : "failed";
    consola.log(
      `  last run: ${outcome} at ${new Date(last.finishedAt).toLocaleString()} (${last.durationMs}ms)${
        last.error?.message ? ` — ${last.error.message}` : ""
      }`
    );
  } else {
    consola.log("  last run: no recorded run");
  }
}
