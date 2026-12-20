// From PostHog's "Customizing destinations" docs (the event and person globals and their sample); PostHog
// documents no signing for webhook destinations, so the shared-secret header is one the destination is given.
import { randomUUID } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import { standardSignature, webhookRequest } from "./sign.js";

/** PostHog's documented sample, plus the `uuid` its event globals list. */
export const POSTHOG_SAMPLE: JsonObject = {
  event: {
    uuid: "01934f2e-7b6a-7c3d-9e8f-0a1b2c3d4e5f",
    event: "$pageview",
    distinct_id: "1234",
    timestamp: "2024-01-01T12:00:00",
    properties: { $current_url: "https://posthog.com" },
  },
  person: {
    name: "max@posthog.com",
    properties: { email: "max@posthog.com", first_name: "Max", last_name: "the Hedgehog" },
  },
};

export interface FakePostHogOptions {
  /** `header` (default) or `standard-webhooks`, as the pack is configured. */
  signing?: "header" | "standard-webhooks";
  header?: string;
}

export interface FakePostHog {
  /** The sample with `event` fields overridden; a new uuid unless one is given. */
  event(
    event?: JsonObject,
    options?: { at?: Date; id?: string; signWith?: string; person?: JsonObject },
  ): Request;
  request(body: JsonObject, options?: { at?: Date; id?: string; signWith?: string }): Request;
}

export function fakePostHog(secret: string, config: FakePostHogOptions = {}): FakePostHog {
  const request: FakePostHog["request"] = (body, options = {}) => {
    const raw = JSON.stringify(body);
    const key = options.signWith ?? secret;
    if (config.signing === "standard-webhooks") {
      const id = options.id ?? `msg_${randomUUID().replaceAll("-", "")}`;
      const timestamp = Math.floor((options.at ?? new Date()).getTime() / 1000);
      return webhookRequest("posthog", raw, {
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": standardSignature(key, id, timestamp, raw),
      });
    }
    return webhookRequest("posthog", raw, { [config.header ?? "x-posthog-secret"]: key });
  };
  return {
    request,
    event(event = {}, options = {}) {
      const sample = POSTHOG_SAMPLE.event as JsonObject;
      return request(
        {
          event: { ...sample, uuid: randomUUID(), ...event },
          person: options.person ?? (POSTHOG_SAMPLE.person as JsonObject),
        },
        options,
      );
    },
  };
}
