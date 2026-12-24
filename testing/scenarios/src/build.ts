import { createHash } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import type { Webhook } from "./scenario.js";

const WEBHOOK_ID = "5a0b7f3e-0c1d-4e2f-8a9b-1c2d3e4f5a6b";

/** A stable UUID-shaped id for a scenario name, so routes and bodies read the same every run. */
export function uuidOf(name: string): string {
  const h = createHash("sha256").update(name).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface LinearWebhook {
  /** The body without `webhookTimestamp`; the signer adds it. */
  body: JsonObject;
  delivery: string;
  /** The route key the inbox gives it, and how the scenario names that route. */
  route: string;
  readableRoute: string;
  /** The ledger's dedupe key for it. */
  sourceEventId: string;
}

/**
 * A Linear Issue or Comment webhook body for a scenario step. `order` is the position the id first appeared in;
 * `prefix` keeps one run's issues apart from another's on a shared server.
 */
export function linearWebhook(
  w: Webhook,
  options: { start: number; order: number; prefix?: string },
): LinearWebhook {
  if (!["issue-created", "issue-updated", "comment-created"].includes(w.fixture)) {
    throw new Error(`unknown linear fixture ${w.fixture}`);
  }
  const prefix = options.prefix ?? "";
  const issue = w.issue ?? "ENG-1";
  const issueId = uuidOf(`issue:${prefix}${issue}`);
  const updatedAt = new Date(options.start + (w.version ?? options.order) * 1000).toISOString();
  const actor: Record<string, string> = w.bot
    ? { id: uuidOf("bot"), type: "integration", name: "Intake bot" }
    : { id: uuidOf("ada"), type: "user", name: "Ada Lovelace", email: "ada@example.com" };
  const url = `https://linear.app/acme/issue/${issue}/scenario`;
  const isComment = w.fixture === "comment-created";
  const action = w.fixture === "issue-updated" ? "update" : "create";
  const entity = isComment ? "Comment" : "Issue";
  const id = isComment ? uuidOf(`comment:${prefix}${w.id}`) : issueId;
  const data: JsonObject = isComment
    ? { id, issueId, body: w.text ?? "A comment.", createdAt: updatedAt, updatedAt }
    : {
        id,
        identifier: issue,
        title: w.text ?? `Issue ${issue}`,
        priority: w.priority ?? 2,
        createdAt: new Date(options.start).toISOString(),
        updatedAt,
        url,
      };
  return {
    body: {
      action,
      actor,
      createdAt: updatedAt,
      data,
      url,
      type: entity,
      organizationId: uuidOf("org"),
      webhookId: WEBHOOK_ID,
    },
    delivery: uuidOf(`delivery:${prefix}${w.id}`),
    route: `linear:issue:${issueId}`,
    readableRoute: `linear:issue:${issue}`,
    sourceEventId: `${WEBHOOK_ID}:${entity}:${action}:${id}${action === "create" ? "" : `:${updatedAt}`}`,
  };
}
