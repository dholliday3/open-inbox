import { createHash, timingSafeEqual } from "node:crypto";
import { type JsonObject, type JsonValue, OpenInboxError, Refusal } from "@dholliday3/open-inbox-core";

/** One signing secret, or one per tenant (`{ acme: "...", globex: "..." }`). */
export type Secret = string | Readonly<Record<string, string>>;

/** A signing secret is required unless the pack is built with `allowUnsigned: true` (refused in production). */
export type SecretOptions =
  { secret: Secret; allowUnsigned?: false } | { secret?: Secret; allowUnsigned: true };

export function configError(source: string, field: string, problem: string): OpenInboxError {
  return new OpenInboxError("config_error", `The ${source} source's ${field} ${problem}.`, [field]);
}

/**
 * Returns the secret for a request's tenant, or undefined for an unsigned pack; throws a config error when
 * it's missing. With a map, a tenant that has no secret is refused.
 */
export function readSecret<T = string>(
  source: string,
  options: SecretOptions,
  decode: (secret: string) => T = (secret) => secret as T,
): ((tenant: string) => T) | undefined {
  const { secret, allowUnsigned } = options as { secret?: unknown; allowUnsigned?: unknown };
  if (allowUnsigned !== undefined && typeof allowUnsigned !== "boolean") {
    throw configError(source, "allowUnsigned", "must be true or false");
  }
  if (allowUnsigned === true) return undefined;
  if (typeof secret === "string" && secret !== "") {
    const one = decode(secret);
    return () => one;
  }
  if (secret && typeof secret === "object" && !Array.isArray(secret)) {
    const entries = Object.entries(secret as Record<string, unknown>);
    if (
      entries.length === 0 ||
      entries.some(([tenant, value]) => tenant === "" || typeof value !== "string" || value === "")
    ) {
      throw configError(source, "secret", "map must give each tenant a non-empty secret");
    }
    const byTenant = new Map(entries.map(([tenant, value]) => [tenant, decode(value as string)]));
    return (tenant) => {
      const found = byTenant.get(tenant);
      if (found === undefined) {
        throw new Refusal(
          "tenant_mismatch",
          `The ${source} source has no signing secret for this tenant. Add the tenant to its secret map.`,
        );
      }
      return found;
    };
  }
  throw configError(source, "secret", "is required: pass the webhook's signing secret");
}

export function readSkew(source: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw configError(source, "maxSkewMs", "must be a number of milliseconds, 0 or more");
  }
  return value;
}

export function parseJsonObject(raw: Uint8Array, source: string): JsonObject {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!isObject(value as JsonValue)) throw new Error(`The ${source} body isn't a JSON object.`);
  return value as JsonObject;
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function child(object: JsonObject | undefined, key: string): JsonObject | undefined {
  const value = object?.[key];
  return isObject(value) ? value : undefined;
}

/** A non-empty string field, else undefined. */
export function text(object: JsonObject | undefined, key: string): string | undefined {
  const value = object?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** ISO strings (a missing zone means UTC) or epoch milliseconds. */
export function toDate(value: JsonValue | undefined): Date | undefined {
  let date: Date | undefined;
  if (typeof value === "number") date = new Date(value);
  else if (typeof value === "string" && value !== "") {
    const zoned = /([zZ]|[+-]\d\d:?\d\d)$/.test(value) || !value.includes("T") ? value : `${value}Z`;
    date = new Date(zoned);
  }
  return date && Number.isFinite(date.getTime()) ? date : undefined;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Constant-time comparison of two strings of any length. */
export function sameText(given: string, expected: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
