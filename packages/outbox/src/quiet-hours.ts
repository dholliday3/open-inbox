export interface QuietHours {
  /** Applies to this destination only. Omit for every destination. */
  destination?: string;
  /** Applies to this recipient only. Omit for every recipient. */
  recipient?: string;
  /** An IANA time zone, for example `America/Los_Angeles`. */
  timeZone: string;
  /** The hour quiet starts, 0–23, local time. */
  start: number;
  /** The hour quiet ends, 0–23, local time. Earlier than `start` means it ends the next day. */
  end: number;
}

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isTimeZone(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock time in `timeZone`, written as if it were UTC. */
function localAsUtc(date: Date, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
    date.getUTCMilliseconds(),
  );
}

/**
 * The first instant whose wall-clock time in `timeZone` is `local` (read as UTC). When the clocks skip
 * `local`, the instant they skip it at, so the result is never earlier than `local` on the wall.
 */
function fromLocal(local: number, timeZone: string): Date {
  const offset = (at: number) => localAsUtc(new Date(at), timeZone) - at;
  const candidates = [local - offset(local - DAY_MS / 2), local - offset(local + DAY_MS / 2)];
  const exact = candidates.filter((c) => localAsUtc(new Date(c), timeZone) === local);
  return new Date(exact.length > 0 ? Math.min(...exact) : Math.max(...candidates));
}

/** When quiet hours end, if `now` is inside them; otherwise null. */
export function quietUntil(now: Date, quiet: QuietHours): Date | null {
  const local = localAsUtc(now, quiet.timeZone);
  const minute = Math.floor((local % DAY_MS) / 60_000);
  const start = quiet.start * 60;
  const end = quiet.end * 60;
  const inside = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  if (!inside) return null;
  const midnight = local - (local % DAY_MS);
  const endLocal = midnight + end * 60_000 + (minute >= end ? DAY_MS : 0);
  return fromLocal(endLocal, quiet.timeZone);
}

/** The most specific rule for this message: recipient and destination, then recipient, then destination, then any. */
export function quietRuleFor(
  rules: readonly QuietHours[],
  destination: string,
  recipient: string,
): QuietHours | undefined {
  const fits = rules.filter(
    (r) =>
      (r.destination === undefined || r.destination === destination) &&
      (r.recipient === undefined || r.recipient === recipient),
  );
  const rank = (r: QuietHours) => (r.recipient !== undefined ? 2 : 0) + (r.destination !== undefined ? 1 : 0);
  return fits.sort((a, b) => rank(b) - rank(a))[0];
}
