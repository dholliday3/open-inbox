import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxEvent, Triage } from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";
import { loadCases, runTriageEval, type TriageCase } from "../src/triage.ts";

const event = (type: string): InboxEvent => ({
  id: type,
  tenant: "default",
  source: "linear",
  sourceEventId: type,
  type,
  subject: null,
  actor: null,
  trust: "internal",
  urgency: "normal",
  occurredAt: new Date(0),
  receivedAt: new Date(0),
  payload: {},
  routeKey: null,
  subjectVersion: null,
  status: "pending",
  reason: null,
  rule: null,
  batchId: null,
  duplicates: 0,
  attempts: 0,
  notBefore: null,
});

const cases: TriageCase[] = [
  { id: "a", split: "dev", event: event("issue.assigned"), label: { worth: true, urgency: "high" } },
  { id: "b", split: "dev", event: event("issue.label"), label: { worth: false } },
  { id: "c", split: "dev", event: event("comment.mention"), label: { worth: true, urgency: "normal" } },
  { id: "d", split: "dev", event: event("issue.boom"), label: { worth: true } },
  { id: "f", split: "dev", event: event("issue.assigned"), label: { worth: true, urgency: "normal" } },
  { id: "e", split: "test", event: event("issue.assigned"), label: { worth: true } },
];

const triage: Triage = async (e) => {
  if (e.type === "issue.boom") throw new Error("model down");
  if (e.type === "issue.assigned") return { action: "deliver", urgency: "high", reason: "assigned" };
  return { action: "ignore", reason: "noise" };
};

describe("triage eval", () => {
  it("scores one split, counts an error as deliver, and names the misses", async () => {
    let spent = 0;
    const report = await runTriageEval({
      cases,
      split: "dev",
      triage: async (e, c) => {
        spent += 2;
        return triage(e, c);
      },
      spent: () => spent,
    });
    expect(report).toMatchObject({
      cases: 5,
      truePositives: 3,
      falseNegatives: 1,
      trueNegatives: 1,
      falsePositives: 0,
      precision: 1,
      recall: 0.75,
      urgencyAgreement: 0.5,
      costPerEvent: 2,
      errors: 1,
      missed: ["c"],
    });
  });

  it("never shows triage an earlier verdict, and counts a triage that hangs as deliver", async () => {
    const seen: InboxEvent[] = [];
    const old = {
      ...event("issue.label"),
      status: "ignored",
      reason: "triage:noise",
      batchId: "b1",
    } as const;
    const report = await runTriageEval({
      cases: [
        { id: "old", split: "dev", event: old, label: { worth: false } },
        { id: "hang", split: "dev", event: event("issue.hang"), label: { worth: false } },
      ],
      split: "dev",
      timeoutMs: 50,
      triage: (e) => {
        seen.push(e);
        return e.type === "issue.hang"
          ? new Promise(() => {})
          : Promise.resolve({ action: "ignore", reason: "noise" });
      },
    });
    expect(seen[0]).toMatchObject({ status: "classifying", reason: null, batchId: null });
    expect(report).toMatchObject({
      errors: 1,
      falsePositives: 1,
      trueNegatives: 1,
      precision: 0,
      recall: null,
    });
  });

  it("refuses a split with no cases", async () => {
    await expect(
      runTriageEval({ cases: cases.filter((c) => c.split === "dev"), split: "test", triage }),
    ).rejects.toThrow('no "test" cases');
  });

  it("reads a labelled file, revives dates, and names the bad line", () => {
    const dir = mkdtempSync(join(tmpdir(), "oi-triage-"));
    const good = join(dir, "good.jsonl");
    writeFileSync(good, `${JSON.stringify(cases[0])}\n\n${JSON.stringify(cases[1])}\n`);
    const read = loadCases(good);
    expect(read).toHaveLength(2);
    expect(read[0]?.event.occurredAt).toBeInstanceOf(Date);
    const bad = join(dir, "bad.jsonl");
    writeFileSync(bad, `${JSON.stringify(cases[0])}\n${JSON.stringify({ ...cases[1], label: {} })}\n`);
    expect(() => loadCases(bad)).toThrow("bad.jsonl:2: label.worth must be true or false");
  });
});
