// Timer events never arrive over HTTP: the app ingests them from its own schedules with `inbox.ingest`.
import {
  type InboxEvent,
  type IncomingEvent,
  type JsonObject,
  Refusal,
  type SourcePack,
} from "@dholliday3/open-inbox-core";
import { configError } from "./util.js";

export interface TimerOptions {
  /** Default `timer`. */
  name?: string;
  /** Default: the subject, `timer:<schedule>`. */
  routeKey?: (event: InboxEvent) => string | undefined;
}

export interface TimerPack extends SourcePack {
  /** One occurrence of a schedule, ready for `inbox.ingest`; the occurrence time is its dedupe key. */
  occurrence(schedule: string, at: Date, payload?: JsonObject): IncomingEvent;
}

export function timer(options: TimerOptions = {}): TimerPack {
  const name = options.name ?? "timer";
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
    throw configError("timer", "name", "must be letters, digits, - or _");
  }
  if (options.routeKey !== undefined && typeof options.routeKey !== "function") {
    throw configError(name, "routeKey", "must be a function");
  }
  const pack: TimerPack = {
    name,
    signed: true,
    verify() {
      throw new Refusal(
        "bad_signature",
        `The ${name} source takes no HTTP requests. Ingest its events with inbox.ingest from your schedule.`,
      );
    },
    parse: () => [],
    occurrence(schedule, at, payload = {}) {
      if (typeof schedule !== "string" || schedule === "") throw new TypeError("Name the schedule.");
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new TypeError("Pass a valid Date.");
      return {
        sourceEventId: `${schedule}@${at.toISOString()}`,
        type: `${name}.${schedule}`,
        subject: `${name}:${schedule}`,
        trust: "internal",
        occurredAt: at,
        payload: { ...payload, schedule, at: at.toISOString() },
      };
    },
  };
  if (options.routeKey) pack.routeKey = options.routeKey;
  return pack;
}
