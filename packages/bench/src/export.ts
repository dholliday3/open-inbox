import { createHash } from "node:crypto";
import type { InboxEvent } from "@dholliday3/open-inbox-core";
import { checkSchemaName } from "@dholliday3/open-inbox-postgres";
import pg from "pg";
import { classifying } from "./triage.js";

export interface ExportOptions {
  connectionString: string;
  /** Default `open_inbox`. */
  schema?: string;
  tenant: string;
  /** Only events received at or after this time. */
  since?: Date;
  /** Newest first. Default 500. */
  limit?: number;
}

/** A triaged event waiting for a person's label. Fill `worth` (and `urgency` if it matters) before running the eval. */
export interface UnlabelledCase {
  id: string;
  split: "dev" | "test";
  event: InboxEvent;
  label: { worth: null; urgency: null };
}

/**
 * Reads the events that reached triage from a ledger, as stored (after the `redact` hook), for labelling.
 * The earlier verdict is removed (status, reason, batch, urgency back to normal), so neither the labeller
 * nor the triage under test sees it; an urgency a rule set is lost with it.
 * Each event lands in the same split every time: one in five, by a hash of its id, is held out as `test`.
 */
export async function exportCases(options: ExportOptions): Promise<UnlabelledCase[]> {
  const schema = checkSchemaName(options.schema ?? "open_inbox");
  const db = new pg.Pool({ connectionString: options.connectionString, max: 1 });
  try {
    const { rows } = await db.query<Row>(
      `select id, tenant, source, source_event_id, type, subject, actor, trust, occurred_at, received_at,
              payload, route_key, subject_version, status, reason, rule, batch_id, duplicates, attempts, not_before
         from "${schema}".events
        where tenant = $1 and (reason like 'triage:%' or reason = 'triage_unsure')
          and ($2::timestamptz is null or received_at >= $2)
        order by received_at desc
        limit $3`,
      [options.tenant, options.since ?? null, options.limit ?? 500],
    );
    return rows.map((r) => ({
      id: r.id,
      split: splitOf(r.id),
      event: classifying({
        id: r.id,
        tenant: r.tenant,
        source: r.source,
        sourceEventId: r.source_event_id,
        type: r.type,
        subject: r.subject,
        actor: r.actor,
        trust: r.trust,
        urgency: "normal",
        occurredAt: r.occurred_at,
        receivedAt: r.received_at,
        payload: r.payload,
        routeKey: r.route_key,
        subjectVersion: r.subject_version,
        status: r.status,
        reason: r.reason,
        rule: r.rule,
        batchId: r.batch_id,
        duplicates: r.duplicates,
        attempts: r.attempts,
        notBefore: r.not_before,
      }),
      label: { worth: null, urgency: null },
    }));
  } finally {
    await db.end();
  }
}

function splitOf(id: string): "dev" | "test" {
  return (createHash("sha256").update(id).digest()[0] ?? 0) % 5 === 0 ? "test" : "dev";
}

interface Row {
  id: string;
  tenant: string;
  source: string;
  source_event_id: string;
  type: string;
  subject: string | null;
  actor: InboxEvent["actor"];
  trust: InboxEvent["trust"];
  occurred_at: Date;
  received_at: Date;
  payload: InboxEvent["payload"];
  route_key: string | null;
  subject_version: string | null;
  status: InboxEvent["status"];
  reason: string | null;
  rule: string | null;
  batch_id: string | null;
  duplicates: number;
  attempts: number;
  not_before: Date | null;
}
