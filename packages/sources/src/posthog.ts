// Format: PostHog docs "Customizing destinations" (event globals) and "Send PostHog event data using webhooks".
import type {
  Actor,
  InboxEvent,
  IncomingEvent,
  JsonObject,
  SourcePack,
  Trust,
} from "@dholliday3/open-inbox-core";
import { Refusal } from "@dholliday3/open-inbox-core";
import { decodeSecret, readStandardHeaders, STANDARD_TOLERANCE_MS, verifyStandard } from "./signing.js";
import {
  child,
  configError,
  parseJsonObject,
  readSecret,
  readSkew,
  type SecretOptions,
  sameText,
  text,
  toDate,
} from "./util.js";

/** The `event` object of PostHog's default webhook body. */
export interface PostHogEvent {
  uuid?: string;
  event: string;
  distinct_id?: string;
  properties: JsonObject;
  timestamp?: string;
  url?: string;
}

export type PostHogOptions = SecretOptions & {
  /**
   * `header` (default): the destination sends the secret in a header you add to it, compared in constant time.
   * `standard-webhooks`: the request is signed with Standard Webhooks and `secret` is its `whsec_` secret.
   */
  signing?: "header" | "standard-webhooks";
  /** The header that carries the secret in `header` signing. Default `x-posthog-secret`. */
  header?: string;
  /** Default `posthog:<event name>`. */
  routeKey?: (event: PostHogEvent, inboxEvent: InboxEvent) => string | undefined;
  /** Default `untrusted`: anyone with the public project key can send events. Pass `internal` for a destination that only forwards your server's events or alerts. */
  trust?: Trust;
  /** For `standard-webhooks` signing. Default 5 minutes, the Svix libraries' tolerance. */
  maxSkewMs?: number;
};

function postHogEvent(payload: JsonObject): PostHogEvent | undefined {
  const raw = child(payload, "event");
  const name = text(raw, "event");
  if (!raw || !name) return undefined;
  return { ...(raw as unknown as PostHogEvent), event: name, properties: child(raw, "properties") ?? {} };
}

/** PostHog webhook destinations, with the default body `{ event, person }`. */
export function posthog(options: PostHogOptions): SourcePack {
  const signing = options.signing ?? "header";
  if (signing !== "header" && signing !== "standard-webhooks") {
    throw configError("posthog", "signing", 'must be "header" or "standard-webhooks"');
  }
  const headerName = options.header ?? "x-posthog-secret";
  if (typeof headerName !== "string" || !/^[A-Za-z0-9-]+$/.test(headerName)) {
    throw configError("posthog", "header", "must be an HTTP header name");
  }
  const trust = options.trust ?? "untrusted";
  if (trust !== "internal" && trust !== "untrusted") {
    throw configError("posthog", "trust", 'must be "internal" or "untrusted"');
  }
  if (options.routeKey !== undefined && typeof options.routeKey !== "function") {
    throw configError("posthog", "routeKey", "must be a function");
  }
  const secretFor = readSecret("posthog", options);
  const keyFor =
    secretFor !== undefined && signing === "standard-webhooks"
      ? readSecret("posthog", options, (secret) => decodeSecret("posthog", secret))
      : undefined;
  const toleranceMs = readSkew("posthog", options.maxSkewMs, STANDARD_TOLERANCE_MS);
  const routeKey = options.routeKey;

  return {
    name: "posthog",
    signed: secretFor !== undefined,

    verify(request) {
      if (secretFor === undefined) return;
      if (keyFor !== undefined) {
        verifyStandard(request, {
          source: "PostHog",
          key: keyFor(request.tenant),
          prefix: "webhook",
          toleranceMs,
        });
        return;
      }
      const secret = secretFor(request.tenant);
      const given = request.headers.get(headerName) ?? "";
      if (!sameText(given, secret)) {
        throw new Refusal(
          "bad_signature",
          `The ${headerName} header is missing or wrong. Set it to the secret in the PostHog destination's headers.`,
        );
      }
    },

    parse(request): IncomingEvent[] {
      const body = parseJsonObject(request.rawBody, "PostHog");
      const event = postHogEvent(body);
      if (!event) throw new Error("A PostHog webhook body needs event.event.");
      const id =
        event.uuid ??
        (signing === "standard-webhooks" ? readStandardHeaders(request.headers, "webhook").id : undefined);
      if (!id) throw new Error("A PostHog webhook body needs event.uuid; add it to the destination's body.");
      const person = child(body, "person");
      const actor: Actor = {};
      if (event.distinct_id) actor.id = event.distinct_id;
      const name = text(person, "name");
      if (name) actor.name = name;
      return [
        {
          sourceEventId: id,
          type: `posthog.${event.event}`,
          trust,
          occurredAt: toDate(event.timestamp) ?? request.now,
          payload: body,
          ...(Object.keys(actor).length > 0 ? { actor } : {}),
        },
      ];
    },

    routeKey(inboxEvent) {
      const event = postHogEvent(inboxEvent.payload);
      if (!event) return undefined;
      return routeKey?.(event, inboxEvent) ?? `posthog:${event.event}`;
    },
  };
}
