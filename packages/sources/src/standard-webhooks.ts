// Format: the Standard Webhooks spec (https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).
import type { InboxEvent, IncomingEvent, JsonObject, SourcePack, Trust } from "@dholliday3/open-inbox-core";
import { decodeSecret, readStandardHeaders, STANDARD_TOLERANCE_MS, verifyStandard } from "./signing.js";
import {
  configError,
  parseJsonObject,
  readSecret,
  readSkew,
  type SecretOptions,
  text,
  toDate,
} from "./util.js";

/** What `toEvent` may set. It may mark an event untrusted, never trusted. */
export type StandardWebhookEvent = Partial<Omit<IncomingEvent, "trust">> & { trust?: "untrusted" };

export type StandardWebhooksOptions = SecretOptions & {
  /** The source's name, also its URL path segment. */
  name: string;
  /** Maps the body to an event. By default: type `<name>.<body.type>`, `body.timestamp`, the whole body. */
  toEvent?: (body: JsonObject, meta: { id: string; timestamp: Date }) => StandardWebhookEvent;
  /** Default `untrusted`; pass `internal` for your own systems. */
  trust?: Trust;
  routeKey?: (event: InboxEvent) => string | undefined;
  /** Default 5 minutes, the Svix libraries' tolerance; the spec names none. */
  maxSkewMs?: number;
};

/** Any sender that signs with Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`). */
export function standardWebhooks(options: StandardWebhooksOptions): SourcePack {
  const name: unknown = options.name;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
    throw configError("standard-webhooks", "name", "must be letters, digits, - or _");
  }
  const keyFor = readSecret(name, options, (secret) => decodeSecret(name, secret));
  const toleranceMs = readSkew(name, options.maxSkewMs, STANDARD_TOLERANCE_MS);
  const trust = options.trust ?? "untrusted";
  if (trust !== "internal" && trust !== "untrusted") {
    throw configError(name, "trust", 'must be "internal" or "untrusted"');
  }
  if (options.toEvent !== undefined && typeof options.toEvent !== "function") {
    throw configError(name, "toEvent", "must be a function");
  }
  if (options.routeKey !== undefined && typeof options.routeKey !== "function") {
    throw configError(name, "routeKey", "must be a function");
  }
  const { toEvent, routeKey } = options;

  const pack: SourcePack = {
    name,
    signed: keyFor !== undefined,

    verify(request) {
      if (keyFor === undefined) return;
      verifyStandard(request, { source: name, key: keyFor(request.tenant), prefix: "webhook", toleranceMs });
    },

    parse(request): IncomingEvent[] {
      const body = parseJsonObject(request.rawBody, name);
      const { id, timestamp } = readStandardHeaders(request.headers, "webhook");
      if (!id) throw new Error(`The ${name} request has no webhook-id header.`);
      const sentAt =
        timestamp && /^\d{1,12}$/.test(timestamp) ? new Date(Number(timestamp) * 1000) : request.now;
      const type = text(body, "type");
      const event: IncomingEvent = {
        sourceEventId: id,
        type: `${name}.${type ?? "event"}`,
        trust,
        occurredAt: toDate(body.timestamp) ?? sentAt,
        payload: body,
      };
      const mapped = toEvent?.(body, { id, timestamp: sentAt }) ?? {};
      for (const [field, value] of Object.entries(mapped) as Array<[keyof IncomingEvent, never]>) {
        if (value !== undefined && field !== "trust") event[field] = value;
      }
      if (mapped.trust === "untrusted") event.trust = "untrusted";
      return [event];
    },
  };
  if (routeKey) pack.routeKey = routeKey;
  return pack;
}
