// Preloaded with `node --import ./clock.mjs` for the schedules run: moves this process's clock to
// HARNESS_CLOCK, so the built server's own cron runner reaches a time every schedule fires at.
// A built eve server has no route to trigger a schedule (eve's dispatch route exists only under `eve dev`).
const target = Date.parse(process.env.HARNESS_CLOCK ?? "");
if (Number.isNaN(target)) throw new Error("Set HARNESS_CLOCK to an ISO time.");
const offset = target - Date.now();
const RealDate = Date;
class ShiftedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset);
    else super(...args);
  }
  static now() {
    return RealDate.now() + offset;
  }
}
globalThis.Date = ShiftedDate;
