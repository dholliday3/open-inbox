import { createHash } from "node:crypto";

/** Replaces NUL and unpaired surrogates with U+FFFD, in strings and keys at any depth: Postgres refuses both. */
export function cleanStrings<T>(value: T): T {
  if (typeof value === "string")
    return value.replace(
      /\0|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      "\ufffd",
    ) as T;
  if (Array.isArray(value)) return value.map(cleanStrings) as T;
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanStrings(k), cleanStrings(v)])) as T;
  }
  return value;
}

/** unmeasured: Postgres refuses an index row of about 2.7 KB, and a route key shares its rows with a tenant. */
const MAX_ROUTE_KEY_BYTES = 1_024;

/** The key as the ledger stores it: a longer one becomes its start and a hash, the same every time. */
export function fitRouteKey(key: string): string {
  const clean = cleanStrings(String(key));
  if (Buffer.byteLength(clean) <= MAX_ROUTE_KEY_BYTES) return clean;
  const hash = createHash("sha256").update(clean).digest("hex");
  return cleanStrings(`${clean.slice(0, 200)}:sha256:${hash}`);
}
