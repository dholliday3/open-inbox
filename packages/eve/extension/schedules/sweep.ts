import { defineSchedule } from "eve/schedules";
import { ready } from "../lib/inbox.js";

// Every minute. On Vercel Hobby, where a schedule runs at most every 15 minutes, override it with
// agent/extensions/inbox/schedules/sweep.ts; batches still deliver from the request, so the sweep is the backstop.
export default defineSchedule({
  cron: "* * * * *",
  run({ to, waitUntil, appAuth }) {
    waitUntil(
      (async () => {
        const built = await ready();
        if (!built) return;
        built.runtime.bind({ to, appAuth });
        await Promise.all([built.inbox.sweep(), built.outbox?.sweep()]);
      })(),
    );
  },
});
