import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@dholliday3/open-inbox-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportCases } from "../src/export.ts";
import { loadCases, runTriageEval } from "../src/triage.ts";

const databaseUrl = process.env.OPEN_INBOX_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("ledger export for labelling", () => {
  const schema = `oi_export_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    await migrate(pool, { schema });
    const insert = (id: string, tenant: string, status: string, reason: string, at: string) =>
      pool.query(
        `insert into "${schema}".events (id, tenant, source, source_event_id, type, trust, urgency, occurred_at,
           received_at, payload, status, reason)
         values ($1, $2, 'linear', $1, 'Comment.create', 'internal', 'normal', $5, $5, '{"n":1}', $3, $4)`,
        [id, tenant, status, reason, at],
      );
    await insert("delivered", "acme", "delivered", "triage:asked for a review", "2026-12-02T00:00:00Z");
    await insert("ignored", "acme", "ignored", "triage:bot noise", "2026-12-03T00:00:00Z");
    await insert("unsure", "acme", "delivered", "triage_unsure", "2026-12-04T00:00:00Z");
    await insert("by-rule", "acme", "ignored", "rule:bots", "2026-12-05T00:00:00Z");
    await insert("old", "acme", "delivered", "triage:x", "2026-11-01T00:00:00Z");
    await insert("other-tenant", "globex", "delivered", "triage:x", "2026-12-06T00:00:00Z");
    await pool.query(`update "${schema}".events set urgency = 'high' where id = 'ignored'`);
  });

  afterAll(async () => {
    await pool.query(`drop schema if exists "${schema}" cascade`);
    await pool.end();
  });

  it("exports only one tenant's triaged events, newest first, and the labelled file runs through the eval", async () => {
    const cases = await exportCases({
      connectionString: databaseUrl as string,
      schema,
      tenant: "acme",
      since: new Date("2026-12-01T00:00:00Z"),
    });
    expect(cases.map((c) => c.id)).toEqual(["unsure", "ignored", "delivered"]);
    expect(cases.every((c) => c.label.worth === null)).toBe(true);
    expect(cases[1]?.event).toMatchObject({ status: "classifying", reason: null, urgency: "normal" });
    const again = await exportCases({ connectionString: databaseUrl as string, schema, tenant: "acme" });
    expect(again.find((c) => c.id === "delivered")?.split).toBe(
      cases.find((c) => c.id === "delivered")?.split,
    );

    const file = join(mkdtempSync(join(tmpdir(), "oi-export-")), "cases.jsonl");
    const labelled = cases.map((c) => ({ ...c, split: "dev", label: { worth: c.id !== "ignored" } }));
    writeFileSync(file, labelled.map((c) => JSON.stringify(c)).join("\n"));
    const report = await runTriageEval({
      cases: loadCases(file),
      split: "dev",
      triage: async (event) => ({
        action: event.reason === null ? "deliver" : "ignore",
        reason: "no old verdict",
      }),
    });
    expect(report).toMatchObject({ cases: 3, truePositives: 2, falsePositives: 1, recall: 1 });
  });
});
