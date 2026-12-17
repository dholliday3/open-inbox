import { readFileSync } from "node:fs";
import type { InboxEvent, Triage, Urgency } from "@open-inbox/core";

export interface TriageCase {
  id: string;
  /** `dev` to tune on; `test` is held out and only reported. */
  split: "dev" | "test";
  /** A ledger row as exported for labelling, with private payload fields removed. */
  event: InboxEvent;
  label: { worth: boolean; urgency?: Urgency };
}

export interface TriageReport {
  split: "dev" | "test";
  cases: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  /** Of the events triage delivered, the share a person said were worth a turn. */
  precision: number;
  /** Of the events worth a turn, the share triage delivered. The one that matters most. */
  recall: number;
  /** Of the worthwhile events triage delivered that have a labelled urgency, the share it gave the same urgency. */
  urgencyAgreement: number | null;
  /** What triage spent per event, if `spent` was given. */
  costPerEvent: number | null;
  /** Triage calls that threw or timed out; each counts as `deliver`, as the inbox does. */
  errors: number;
  /** Ids of worthwhile events triage would have ignored. */
  missed: string[];
}

export interface TriageEvalOptions {
  cases: readonly TriageCase[];
  split: "dev" | "test";
  triage: Triage;
  /** Total spent so far, read before and after the run (dollars, tokens, whatever the app counts). */
  spent?: () => number;
  timeoutMs?: number;
}

/** Runs triage over one split of a labelled set and scores it against the labels. */
export async function runTriageEval(options: TriageEvalOptions): Promise<TriageReport> {
  const cases = options.cases.filter((c) => c.split === options.split);
  if (cases.length === 0) throw new Error(`The labelled set has no "${options.split}" cases.`);
  const before = options.spent?.();
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let errors = 0;
  let urgencyLabelled = 0;
  let urgencySame = 0;
  const missed: string[] = [];
  for (const c of cases) {
    let action: "deliver" | "ignore" = "deliver";
    let urgency: Urgency | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
    try {
      const decision = await options.triage(Object.freeze({ ...c.event }), { signal: controller.signal });
      action = decision.action === "ignore" ? "ignore" : "deliver";
      urgency = decision.urgency;
    } catch {
      errors++;
    } finally {
      clearTimeout(timer);
    }
    if (c.label.worth && action === "deliver") tp++;
    else if (c.label.worth) {
      fn++;
      missed.push(c.id);
    } else if (action === "deliver") fp++;
    else tn++;
    if (c.label.worth && c.label.urgency && action === "deliver") {
      urgencyLabelled++;
      if ((urgency ?? "normal") === c.label.urgency) urgencySame++;
    }
  }
  const after = options.spent?.();
  const ratio = (a: number, b: number) => (b === 0 ? 1 : Math.round((a / b) * 1000) / 1000);
  return {
    split: options.split,
    cases: cases.length,
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    trueNegatives: tn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    urgencyAgreement: urgencyLabelled === 0 ? null : ratio(urgencySame, urgencyLabelled),
    costPerEvent: before === undefined || after === undefined ? null : (after - before) / cases.length,
    errors,
    missed,
  };
}

/** Reads a JSON Lines file of labelled cases, one `TriageCase` per line. */
export function loadCases(path: string): TriageCase[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      const c = JSON.parse(line) as TriageCase;
      const where = `${path}:${i + 1}`;
      if (typeof c.id !== "string") throw new Error(`${where}: needs an id`);
      if (c.split !== "dev" && c.split !== "test") throw new Error(`${where}: split must be dev or test`);
      if (!c.event || typeof c.event !== "object") throw new Error(`${where}: needs an event`);
      if (!c.label || typeof c.label.worth !== "boolean")
        throw new Error(`${where}: label.worth must be true or false`);
      const event = c.event as unknown as Record<string, unknown>;
      for (const key of ["occurredAt", "receivedAt", "notBefore"]) {
        if (typeof event[key] === "string") event[key] = new Date(event[key] as string);
      }
      return c;
    });
}
