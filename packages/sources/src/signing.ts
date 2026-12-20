import { createHmac } from "node:crypto";
import { Refusal, type SourceRequest } from "@dholliday3/open-inbox-core";
import { configError, sameBytes } from "./util.js";

/** Svix's reference libraries' tolerance (TOLERANCE_IN_SECONDS = 5 * 60); the Standard Webhooks spec names none. */
export const STANDARD_TOLERANCE_MS = 300_000;

/** Decodes a `whsec_`-prefixed base64 secret (Svix and Standard Webhooks) to its key bytes. */
export function decodeSecret(source: string, secret: string): Buffer {
  const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw configError(source, "secret", 'must be the "whsec_..." signing secret from the provider');
  }
  return Buffer.from(encoded, "base64");
}

export interface StandardHeaders {
  id: string;
  timestamp: string;
  signature: string;
}

/** Svix sends `svix-*` headers; Standard Webhooks senders send `webhook-*`. */
export function readStandardHeaders(headers: Headers, prefix: "svix" | "webhook"): Partial<StandardHeaders> {
  const get = (name: string) => headers.get(`${prefix}-${name}`) ?? undefined;
  return { id: get("id"), timestamp: get("timestamp"), signature: get("signature") };
}

/**
 * Verifies a Standard Webhooks / Svix signature: HMAC-SHA256 over `${id}.${timestamp}.${body}`, base64, in
 * one of the space-separated `v1,<signature>` entries. Then checks the timestamp (seconds) against `now`.
 */
export function verifyStandard(
  request: SourceRequest,
  input: { source: string; key: Buffer; prefix: "svix" | "webhook"; toleranceMs: number },
): StandardHeaders {
  const { id, timestamp, signature } = readStandardHeaders(request.headers, input.prefix);
  const names = `${input.prefix}-id, ${input.prefix}-timestamp and ${input.prefix}-signature`;
  if (!id || !timestamp || !signature) {
    throw new Refusal("bad_signature", `The ${input.source} request is missing ${names}. Send it signed.`);
  }
  const expected = createHmac("sha256", input.key)
    .update(`${id}.${timestamp}.`)
    .update(request.rawBody)
    .digest();
  const matched = signature.split(" ").some((entry) => {
    const [version, value] = entry.split(",", 2);
    return version === "v1" && value !== undefined && sameBytes(Buffer.from(value, "base64"), expected);
  });
  if (!matched) {
    throw new Refusal(
      "bad_signature",
      `The ${input.prefix}-signature header doesn't match the ${input.source} request. Check the signing secret.`,
    );
  }
  const seconds = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isFinite(seconds) || Math.abs(request.now.getTime() - seconds * 1000) > input.toleranceMs) {
    throw new Refusal(
      "stale_timestamp",
      `The ${input.source} request's ${input.prefix}-timestamp is more than ${input.toleranceMs} ms from now. Check the server clock; replays are refused.`,
    );
  }
  return { id, timestamp, signature };
}
