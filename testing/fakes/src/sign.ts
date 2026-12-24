import { createHmac, randomBytes } from "node:crypto";

/** GitHub: `sha256=` + HMAC-SHA256 of the raw body, hex. */
export function githubSignature(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** Linear: HMAC-SHA256 of the raw body, hex. */
export function linearSignature(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** Svix / Standard Webhooks: `v1,` + base64 HMAC-SHA256 of `${id}.${timestamp}.${body}` keyed by the decoded secret. */
export function standardSignature(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** A fresh `whsec_` secret of 32 random bytes. */
export function newStandardSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

export function webhookRequest(source: string, body: string, headers: Record<string, string>): Request {
  return new Request(`https://agent.test/eve/v1/inbox/${source}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}
