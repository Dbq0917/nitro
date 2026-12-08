import { defineTask } from "nitro/task";

export default defineTask({
  meta: {
    name: "lock-hold",
    description: "Holds the run for a configurable duration to observe task status",
  },
  async run({ payload }) {
    const hold = Number(payload.hold ?? 500);
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(hold) ? hold : 500));
    return { result: { held: hold, finishedAt: Date.now() } };
  },
});
