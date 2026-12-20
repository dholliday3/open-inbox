// From Resend's docs: the `email.received` webhook example, the "Retrieve received email" API example
// (GET https://api.resend.com/emails/receiving/{id}, Bearer key) and Svix signing ("Verify webhooks requests").
import { randomUUID } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import { standardSignature, webhookRequest } from "./sign.js";

/** Resend's documented `email.received` example. */
export const RESEND_EMAIL_RECEIVED_SAMPLE: JsonObject = {
  type: "email.received",
  created_at: "2026-02-22T23:41:12.126Z",
  data: {
    email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
    created_at: "2026-02-22T23:41:11.894Z",
    from: "onboarding@resend.dev",
    to: ["delivered@resend.dev"],
    bcc: [],
    cc: [],
    received_for: ["forwarded@example.com"],
    message_id: "<111-222-333@email.example.com>",
    subject: "Sending this example",
    attachments: [
      {
        id: "2a0c9ce0-3112-4728-976e-47ddcd16a318",
        filename: "avatar.png",
        content_type: "image/png",
        content_disposition: "inline",
        content_id: "img001",
      },
    ],
  },
};

/** Resend's documented "Retrieve received email" response. */
export const RESEND_RECEIVED_EMAIL_SAMPLE: JsonObject = {
  object: "email",
  id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
  to: ["delivered@resend.dev"],
  from: "onboarding@resend.dev",
  created_at: "2026-04-03T22:13:42.674Z",
  subject: "Hello World",
  html: "Congrats on sending your <strong>first email</strong>!",
  html_format: "data_uri",
  text: null,
  headers: {
    from: "Acme <onboarding@resend.dev>",
    "return-path": "lucas.costa@resend.com",
    "mime-version": "1.0",
  },
  bcc: [],
  cc: [],
  reply_to: [],
  received_for: ["forwarded@example.com"],
  authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
  message_id: "<111-222-333@email.example.com>",
  raw: {
    download_url: "https://example.resend.com/receiving/raw/054da427-439a-4e91-b785-e4fb1966285f?Signature=x",
    expires_at: "2026-04-03T23:13:42.674Z",
  },
  attachments: [],
};

export interface FakeSvixOptions {
  /** `svix-timestamp`. Default now. */
  at?: Date;
  /** `svix-id`. Default a new `msg_` id. */
  id?: string;
  /** Sign with this secret instead, to forge a request. */
  signWith?: string;
}

export interface FakeResend {
  /** An `email.received` webhook: the documented sample with `data` overrides. */
  emailReceived(data?: JsonObject, options?: FakeSvixOptions): Request;
  request(body: JsonObject, options?: FakeSvixOptions): Request;
}

/** Builds Resend webhook requests signed exactly like Resend's (Svix). `secret` is the `whsec_...` secret. */
export function fakeResend(secret: string): FakeResend {
  const request = (body: JsonObject, options: FakeSvixOptions = {}) => {
    const raw = JSON.stringify(body);
    const id = options.id ?? `msg_${randomUUID().replaceAll("-", "")}`;
    const timestamp = Math.floor((options.at ?? new Date()).getTime() / 1000);
    return webhookRequest("resend-inbound", raw, {
      "svix-id": id,
      "svix-timestamp": String(timestamp),
      "svix-signature": standardSignature(options.signWith ?? secret, id, timestamp, raw),
    });
  };
  return {
    request,
    emailReceived(data = {}, options) {
      const sample = RESEND_EMAIL_RECEIVED_SAMPLE.data as JsonObject;
      return request({ ...RESEND_EMAIL_RECEIVED_SAMPLE, data: { ...sample, ...data } }, options);
    },
  };
}

export interface FakeResendApi {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Every call, with whether it carried the right key; never the key itself. */
  calls: Array<{ url: string; method: string; authorized: boolean }>;
  add(id: string, email: JsonObject): void;
}

/** Resend's received-emails API: answers GET /emails/receiving/{id} for the emails added to it. */
export function fakeResendApi(apiKey: string, emails: Record<string, JsonObject> = {}): FakeResendApi {
  const store = new Map(Object.entries(emails));
  const calls: FakeResendApi["calls"] = [];
  const json = (status: number, body: JsonObject) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return {
    calls,
    add: (id, email) => void store.set(id, email),
    async fetch(url, init) {
      const method = init.method ?? "GET";
      const authorized = new Headers(init.headers).get("authorization") === `Bearer ${apiKey}`;
      calls.push({ url, method, authorized });
      if (!authorized)
        return json(401, { statusCode: 401, name: "validation_error", message: "API key is invalid" });
      const match = new URL(url).pathname.match(/^\/emails\/receiving\/([^/]+)$/);
      const email = match?.[1] ? store.get(decodeURIComponent(match[1])) : undefined;
      if (method !== "GET" || !email)
        return json(404, { statusCode: 404, name: "not_found", message: "Email not found" });
      return json(200, {
        ...RESEND_RECEIVED_EMAIL_SAMPLE,
        ...email,
        id: decodeURIComponent(match?.[1] ?? ""),
      });
    },
  };
}
