import { defineTask } from "nitro/task";

let runs = 0;

export default defineTask({
  meta: {
    name: "lock-count",
    description: "Counts executions and optionally holds to verify single-flight dedup",
  },
  async run({ payload }) {
    runs += 1;
    const hold = Number(payload.hold ?? 0);
    if (Number.isFinite(hold) && hold > 0) {
      await new Promise((resolve) => setTimeout(resolve, hold));
    }
    return { result: { runs } };
  },
});
