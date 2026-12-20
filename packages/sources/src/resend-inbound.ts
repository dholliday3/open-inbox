// Format: Resend docs "email.received" webhook, "Retrieve received email" API and "Verify webhooks requests" (Svix).
import type {
  Actor,
  EnrichResult,
  InboxEvent,
  IncomingEvent,
  JsonObject,
  SourcePack,
} from "@dholliday3/open-inbox-core";
import { decodeSecret, STANDARD_TOLERANCE_MS, verifyStandard } from "./signing.js";
import {
  child,
  configError,
  parseJsonObject,
  readSecret,
  readSkew,
  type SecretOptions,
  text,
  toDate,
} from "./util.js";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type ResendInboundOptions = SecretOptions & {
  /** A Resend API key that can read received emails; used only in the Authorization header of `enrich`. */
  apiKey: string;
  /** Sender domains whose mail is `internal`. Exact match; everything else is `untrusted`. */
  trustedDomains?: string[];
  fetch?: Fetch;
  /** Largest email `enrich` reads from Resend's API; a larger one is delivered without its body, as untrusted. Default 1 MiB, unmeasured. */
  maxEmailBytes?: number;
  /** Default 5 minutes, the Svix libraries' tolerance. */
  maxSkewMs?: number;
};

const API = "https://api.resend.com/emails/receiving/";
const MAX_EMAIL_BYTES = 1_048_576;

/** The response body, or undefined once it passes `max` bytes. */
async function readCapped(response: Response, max: number): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `Ann <ann@acme.com>` → `{ address: "ann@acme.com", name: "Ann" }`. */
function mailbox(value: string | undefined): { address: string; name?: string } | undefined {
  if (!value) return undefined;
  const angled = value.match(/^\s*"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/);
  if (angled?.[2]) return angled[1] ? { address: angled[2], name: angled[1] } : { address: angled[2] };
  const bare = value.trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(bare) ? { address: bare } : undefined;
}

const domainOf = (value: string | undefined) => mailbox(value)?.address.split("@").pop()?.toLowerCase();

/** The first message id in a `References` / `In-Reply-To` value: the thread's root. */
function firstMessageId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.match(/<([^<>\s]+)>/)?.[1] ?? value.trim().split(/\s+/)[0] ?? undefined;
}

function header(headers: JsonObject | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const value = key === undefined ? undefined : headers[key];
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Groups a reply with its original: the root of `References`, else `In-Reply-To`, else the email's own id. */
function threadKey(payload: JsonObject): string {
  const data = child(payload, "data");
  const headers = child(child(payload, "email"), "headers");
  const root =
    firstMessageId(header(headers, "references")) ??
    firstMessageId(header(headers, "in-reply-to")) ??
    firstMessageId(text(data, "message_id")) ??
    `resend:${text(data, "email_id") ?? "unknown"}`;
  return `email:thread:${root}`;
}

/** Resend inbound email (`email.received`), Svix-signed; the body is fetched in `enrich`. */
export function resendInbound(options: ResendInboundOptions): SourcePack {
  const keyFor = readSecret("resend-inbound", options, (secret) => decodeSecret("resend-inbound", secret));
  const toleranceMs = readSkew("resend-inbound", options.maxSkewMs, STANDARD_TOLERANCE_MS);
  const apiKey: unknown = options.apiKey;
  if (typeof apiKey !== "string" || apiKey === "") {
    throw configError("resend-inbound", "apiKey", "is required: a Resend key that can read received emails");
  }
  const domains = options.trustedDomains ?? [];
  if (!Array.isArray(domains) || domains.some((d) => typeof d !== "string" || d === "")) {
    throw configError("resend-inbound", "trustedDomains", "must be a list of domain names");
  }
  const trusted = new Set(domains.map((d) => d.toLowerCase()));
  const fetchFn: Fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const maxEmailBytes: unknown = options.maxEmailBytes ?? MAX_EMAIL_BYTES;
  if (typeof maxEmailBytes !== "number" || !Number.isInteger(maxEmailBytes) || maxEmailBytes <= 0) {
    throw configError("resend-inbound", "maxEmailBytes", "must be a positive whole number of bytes");
  }

  return {
    name: "resend-inbound",
    signed: keyFor !== undefined,

    verify(request) {
      if (keyFor === undefined) return;
      verifyStandard(request, { source: "Resend", key: keyFor(request.tenant), prefix: "svix", toleranceMs });
    },

    parse(request): IncomingEvent[] {
      const body = parseJsonObject(request.rawBody, "Resend");
      if (text(body, "type") !== "email.received") return [];
      const data = child(body, "data");
      const emailId = text(data, "email_id");
      if (!emailId) throw new Error("A Resend email.received event needs data.email_id.");
      const sender = mailbox(text(data, "from"));
      const domain = sender?.address.split("@").pop()?.toLowerCase();
      const actor: Actor | undefined = sender
        ? { email: sender.address, ...(sender.name ? { name: sender.name } : {}) }
        : undefined;
      const messageId = firstMessageId(text(data, "message_id"));
      return [
        {
          sourceEventId: emailId,
          type: "resend.email.received",
          subject: `email:message:${messageId ?? emailId}`,
          trust: domain !== undefined && trusted.has(domain) ? "internal" : "untrusted",
          occurredAt: toDate(data?.created_at) ?? toDate(body.created_at) ?? request.now,
          payload: body,
          routeKey: threadKey(body),
          ...(actor ? { actor } : {}),
        },
      ];
    },

    routeKey: (event: InboxEvent) => threadKey(event.payload),

    async enrich(event, context): Promise<EnrichResult | undefined> {
      const data = child(event.payload, "data");
      const emailId = text(data, "email_id");
      if (!emailId) return undefined;
      const response = await fetchFn(`${API}${encodeURIComponent(emailId)}`, {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: context.signal,
      });
      if (!response.ok) throw new Error(`Resend's received-emails API answered ${response.status}.`);
      const body = await readCapped(response, maxEmailBytes);
      if (body === undefined) {
        return { payload: { ...event.payload, emailTooLarge: true }, trust: "untrusted" };
      }
      const fetched: unknown = JSON.parse(body);
      if (typeof fetched !== "object" || fetched === null || Array.isArray(fetched)) {
        throw new Error("Resend's received-emails API didn't return an email.");
      }
      // `raw` holds a signed download link: a credential, not content.
      const { raw: _raw, ...email } = fetched as JsonObject;
      // Inline images come as data: URIs in the HTML; the text part says the same in far less.
      if (typeof email.text === "string" && email.text !== "" && typeof email.html === "string")
        delete email.html;
      const payload: JsonObject = { ...event.payload, email };
      if (event.trust !== "internal") return { payload };
      const auth = child(email, "authentication");
      const headerDomain = domainOf(header(child(email, "headers"), "from"));
      const forged =
        text(auth, "dmarc") !== "pass" ||
        headerDomain === undefined ||
        headerDomain !== domainOf(text(data, "from"));
      return forged ? { payload, trust: "untrusted" } : { payload };
    },
  };
}
