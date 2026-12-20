// From the Standard Webhooks spec (https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).
import { randomUUID } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import { standardSignature, webhookRequest } from "./sign.js";

/** The spec's example payload. */
export const STANDARD_WEBHOOKS_SAMPLE: JsonObject = {
  type: "example.event",
  timestamp: "2022-11-03T20:26:10.344522Z",
  data: { foo: "bar", fizzbuzz: 2 },
};

/** Svix's published manual-verification test vector. */
export const SVIX_TEST_VECTOR = {
  secret: "whsec_plJ3nmyCDGBKInavdOK15jsl",
  body: '{"event_type":"ping","data":{"success":true}}',
  id: "msg_loFOjxBNrRLzqYUf",
  timestamp: 1731705121,
  signature: "v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=",
} as const;

export interface FakeStandardWebhooks {
  send(
    body: JsonObject | string,
    options?: { source?: string; id?: string; at?: Date; signWith?: string; signature?: string },
  ): Request;
}

/** Builds requests signed per Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`). */
export function fakeStandardWebhooks(secret: string): FakeStandardWebhooks {
  return {
    send(body, options = {}) {
      const raw = typeof body === "string" ? body : JSON.stringify(body);
      const id = options.id ?? `msg_${randomUUID().replaceAll("-", "")}`;
      const timestamp = Math.floor((options.at ?? new Date()).getTime() / 1000);
      return webhookRequest(options.source ?? "webhook", raw, {
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature":
          options.signature ?? standardSignature(options.signWith ?? secret, id, timestamp, raw),
      });
    },
  };
}
