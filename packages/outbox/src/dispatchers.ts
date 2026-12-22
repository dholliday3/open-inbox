import { createHash, createHmac } from "node:crypto";
import { OpenInboxError } from "@dholliday3/open-inbox-core";
import { type Dispatcher, PermanentDispatchError } from "./interfaces.js";

type Fetch = typeof globalThis.fetch;

/** Header values must be printable ASCII; checking up front keeps a bad key out of fetch's error text. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** Refuses a value that's wrong, and returns the names of those not set: a build runs with no secrets. */
function unsetIn(fields: Record<string, unknown>, what: string, headers: string[] = []): string[] {
  const set = Object.entries(fields).filter(([, v]) => v !== undefined && v !== "");
  const bad = set
    .filter(([k, v]) => typeof v !== "string" || (headers.includes(k) && !HEADER_SAFE.test(v)))
    .map(([k]) => k);
  if (bad.length > 0) {
    throw new OpenInboxError("config_error", `${what} options are invalid: ${bad.join(", ")}.`, bad);
  }
  return Object.keys(fields).filter((k) => !set.some(([name]) => name === k));
}

/** For a caller that skips `outbox.send`, which refuses a destination with something unset. */
function requireSet(unset: string[], what: string): void {
  if (unset.length === 0) return;
  throw new OpenInboxError("config_error", `${what} has no ${unset.join(" or ")}.`, unset);
}

/** Retrying can help after a timeout, a rate limit or a server error; not after any other 4xx. */
function httpError(provider: string, status: number, code?: string): Error {
  const text = `${provider} answered ${status}${code ? ` ${code}` : ""}`;
  return status === 408 || status === 429 || status >= 500
    ? new Error(text)
    : new PermanentDispatchError(text);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const SLACK_PERMANENT = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "missing_scope",
  "msg_too_long",
  "no_text",
  "restricted_action",
  "invalid_arguments",
  "invalid_blocks",
  "invalid_charset",
  "channel_is_archived",
]);

/**
 * Posts with Slack's chat.postMessage. The recipient is a channel id; `meta.threadTs` replies in a thread.
 * Slack takes no idempotency key, so a lost response can mean a repeat post.
 */
export function slackDispatcher(options: { token: string | undefined; fetch?: Fetch }): Dispatcher {
  const unset = unsetIn({ token: options?.token }, "slackDispatcher", ["token"]);
  const { token } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  return {
    kind: "slack",
    unset,
    async send({ message, signal }) {
      requireSet(unset, "slackDispatcher");
      const threadTs = message.meta?.threadTs;
      const response = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        signal,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          channel: message.recipient,
          text: message.body,
          ...(typeof threadTs === "string" ? { thread_ts: threadTs } : {}),
        }),
      });
      if (!response.ok) throw httpError("Slack", response.status);
      const result = await readJson(response);
      if (result.ok !== true || typeof result.ts !== "string") {
        const code = typeof result.error === "string" ? result.error : "unknown_error";
        if (code === "ratelimited" || code === "rate_limited" || !SLACK_PERMANENT.has(code)) {
          throw new Error(`Slack answered ${code}`);
        }
        throw new PermanentDispatchError(`Slack answered ${code}`);
      }
      return { providerMessageId: result.ts };
    },
  };
}

/**
 * Sends email with Resend's POST /emails. The recipient is an address; a subject is required. `meta.html`
 * adds an HTML part.
 */
export function resendDispatcher(options: {
  apiKey: string | undefined;
  from: string | undefined;
  fetch?: Fetch;
}): Dispatcher {
  const unset = unsetIn({ apiKey: options?.apiKey, from: options?.from }, "resendDispatcher", ["apiKey"]);
  const { apiKey, from } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  return {
    kind: "email",
    unset,
    async send({ message, idempotencyKey, signal }) {
      requireSet(unset, "resendDispatcher");
      if (message.subject === null || message.subject === "") {
        throw new PermanentDispatchError("Resend needs a subject; send the message with one.");
      }
      const html = message.meta?.html;
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        signal,
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          // https://resend.com/docs/dashboard/emails/idempotency-keys: kept 24 hours, up to 256 characters.
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify({
          from,
          to: [message.recipient],
          subject: message.subject,
          text: message.body,
          ...(typeof html === "string" ? { html } : {}),
        }),
      });
      const result = await readJson(response);
      const code = typeof result.name === "string" ? result.name : undefined;
      if (!response.ok) {
        if (code === "concurrent_idempotent_requests")
          throw new Error(`Resend answered ${response.status} ${code}`);
        throw httpError("Resend", response.status, code);
      }
      if (typeof result.id !== "string") throw new Error("Resend answered without an email id");
      return { providerMessageId: result.id };
    },
  };
}

function signingKey(secret: string): Buffer | null {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  if (raw === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  return Buffer.from(raw, "base64");
}

/**
 * POSTs `{ type, timestamp, data }` signed with Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`). The id is the same on every retry, so the receiver can drop repeats.
 */
export function webhookDispatcher(options: {
  url: string | undefined;
  /** `whsec_` followed by base64, as Standard Webhooks secrets are written. */
  secret: string | undefined;
  fetch?: Fetch;
  now?: () => Date;
}): Dispatcher {
  const { url, secret } = options ?? {};
  const unset = unsetIn({ url, secret }, "webhookDispatcher");
  const bad: string[] = [];
  if (url && !URL.canParse(url)) bad.push("url");
  const key = secret ? signingKey(secret) : null;
  if (secret && !key) bad.push("secret");
  if (bad.length > 0) {
    throw new OpenInboxError(
      "config_error",
      `webhookDispatcher options are invalid: ${bad.join(", ")}.`,
      bad,
    );
  }
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  return {
    kind: "webhook",
    unset,
    async send({ message, idempotencyKey, signal }) {
      requireSet(unset, "webhookDispatcher");
      const id = `msg_${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32)}`;
      const at = now();
      const timestamp = String(Math.floor(at.getTime() / 1000));
      const payload = JSON.stringify({
        type: "outbox.message",
        timestamp: at.toISOString(),
        data: {
          id: message.id,
          tenant: message.tenant,
          destination: message.destination,
          recipient: message.recipient,
          kind: message.kind,
          subject: message.subject,
          body: message.body,
          meta: message.meta,
          urgency: message.urgency,
          createdAt: message.createdAt.toISOString(),
        },
      });
      const signature = createHmac("sha256", key as Buffer)
        .update(`${id}.${timestamp}.${payload}`)
        .digest("base64");
      const response = await fetch(url as string, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
        },
        body: payload,
      });
      if (!response.ok) throw httpError("The webhook", response.status);
      return { providerMessageId: id };
    },
  };
}
