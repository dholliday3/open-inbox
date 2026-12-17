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
