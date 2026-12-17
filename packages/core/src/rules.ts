import type { InboxEvent, JsonValue, Urgency } from "./types.js";

export type RuleAction = "deliver" | "keep" | "drop";

type Scalar = string | number | boolean | null;
/** A value to match: a scalar, a list (any of), or a string ending in `*` (prefix). */
export type MatchValue = Scalar | Scalar[];

/**
 * Field paths to values. Top-level keys: `source`, `type`, `subject`, `trust`, `urgency`, `tenant`,
 * `actor.<field>`, `payload.<path>`; `{ actor: { isBot: true } }` is the same as `{ "actor.isBot": true }`.
 * Every key must match.
 */
export interface RuleMatch {
  [path: string]: MatchValue | RuleMatch;
}

export interface Rule {
  name: string;
  /** Only this tenant's events. */
  tenant?: string;
  match: RuleMatch | ((event: InboxEvent) => boolean);
  then: RuleAction;
  /** Overrides the route key for events this rule delivers. */
  routeKey?: string | ((event: InboxEvent) => string);
  urgency?: Urgency;
}

export interface RuleOutcome {
  action: RuleAction;
  rule: string | null;
  routeKey?: string;
  urgency?: Urgency;
}

const TOP_LEVEL = new Set(["source", "type", "subject", "trust", "urgency", "tenant", "actor", "payload"]);
const ACTIONS = new Set<string>(["deliver", "keep", "drop"]);

/** Problems with one rule, each as a field path. Empty when the rule is fine. */
export function ruleProblems(rule: unknown, index: number): string[] {
  const at = `rules[${index}]`;
  if (typeof rule !== "object" || rule === null) return [at];
  const r = rule as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof r.name !== "string" || r.name.length === 0) problems.push(`${at}.name`);
  if (typeof r.then !== "string" || !ACTIONS.has(r.then)) problems.push(`${at}.then`);
  if (r.tenant !== undefined && typeof r.tenant !== "string") problems.push(`${at}.tenant`);
  if (r.urgency !== undefined && r.urgency !== "normal" && r.urgency !== "high")
    problems.push(`${at}.urgency`);
  if (r.routeKey !== undefined && typeof r.routeKey !== "string" && typeof r.routeKey !== "function") {
    problems.push(`${at}.routeKey`);
  }
  if (typeof r.match === "function") return problems;
  if (typeof r.match !== "object" || r.match === null || Array.isArray(r.match)) {
    problems.push(`${at}.match`);
    return problems;
  }
  for (const [key, value] of Object.entries(flatten(r.match as RuleMatch))) {
    const top = key.split(".")[0] ?? "";
    if (!TOP_LEVEL.has(top) || ((top === "actor" || top === "payload") && !key.includes("."))) {
      problems.push(`${at}.match.${key}`);
    } else if (!isMatchValue(value)) {
      problems.push(`${at}.match.${key}`);
    }
  }
  return problems;
}

function flatten(match: RuleMatch, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(match)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      Object.assign(out, flatten(value, path));
    else out[path] = value;
  }
  return out;
}

function isScalar(value: unknown): value is Scalar {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function isMatchValue(value: unknown): value is MatchValue {
  return isScalar(value) || (Array.isArray(value) && value.length > 0 && value.every(isScalar));
}

function lookup(event: InboxEvent, path: string): JsonValue | undefined {
  const [top, ...rest] = path.split(".");
  let value: unknown;
  switch (top) {
    case "payload":
      value = event.payload;
      break;
    case "actor":
      value = event.actor ?? undefined;
      break;
    default:
      return (event as unknown as Record<string, JsonValue>)[top ?? ""];
  }
  for (const part of rest) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value as JsonValue | undefined;
}

function matchOne(actual: JsonValue | undefined, expected: Scalar): boolean {
  if (actual === undefined) return false;
  if (Array.isArray(actual)) return actual.some((item) => matchOne(item, expected));
  if (typeof expected === "string" && expected.endsWith("*") && typeof actual === "string") {
    return actual.startsWith(expected.slice(0, -1));
  }
  return actual === expected;
}

function matches(rule: Rule, event: InboxEvent): boolean {
  if (rule.tenant !== undefined && rule.tenant !== event.tenant) return false;
  if (typeof rule.match === "function") return rule.match(event);
  for (const [path, expected] of Object.entries(flatten(rule.match) as Record<string, MatchValue>)) {
    const actual = lookup(event, path);
    const options = Array.isArray(expected) ? expected : [expected];
    if (!options.some((option) => matchOne(actual, option))) return false;
  }
  return true;
}

/** First matching rule wins; with none, `defaultAction`. */
export function applyRules(
  rules: readonly Rule[],
  event: InboxEvent,
  defaultAction: RuleAction,
): RuleOutcome {
  for (const rule of rules) {
    if (!matches(rule, event)) continue;
    const outcome: RuleOutcome = { action: rule.then, rule: rule.name };
    if (rule.routeKey !== undefined) {
      outcome.routeKey = typeof rule.routeKey === "function" ? rule.routeKey(event) : rule.routeKey;
    }
    if (rule.urgency !== undefined) outcome.urgency = rule.urgency;
    return outcome;
  }
  return { action: defaultAction, rule: null };
}
