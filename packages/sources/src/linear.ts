// Format: Linear developer docs, "Webhooks" (https://linear.app/developers/webhooks).
import { createHash, createHmac } from "node:crypto";
import {
  type Actor,
  DEFAULTS,
  type IncomingEvent,
  type JsonObject,
  Refusal,
  type SourcePack,
} from "@dholliday3/open-inbox-core";
import {
  child,
  parseJsonObject,
  readSecret,
  readSkew,
  type SecretOptions,
  sameBytes,
  text,
  toDate,
} from "./util.js";

export type LinearOptions = SecretOptions & {
  /** How far `webhookTimestamp` may be from now. Default 60 s, Linear's documented window. */
  maxSkewMs?: number;
};

const PAST: Record<string, string> = { create: "created", update: "updated", remove: "removed" };

/** `IssueLabel` → `issue_label`. */
const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Linear issue and comment URLs carry the issue identifier: `.../issue/ENG-123/title#comment-...`. */
function identifierFromUrl(url: string | undefined): string | undefined {
  return url?.match(/\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)(?:[/#?]|$)/)?.[1];
}

function actorOf(body: JsonObject): Actor | undefined {
  const raw = child(body, "actor");
  if (!raw) return undefined;
  const actor: Actor = {};
  const id = text(raw, "id");
  const name = text(raw, "name");
  const email = text(raw, "email");
  const kind = text(raw, "type");
  if (id) actor.id = id;
  if (name) actor.name = name;
  if (email) actor.email = email;
  // Linear's actor is a user, an OAuth client or an integration; only users are people.
  if (kind) actor.isBot = kind.toLowerCase() !== "user";
  return actor;
}

/** Linear leaves `updatedAt` alone on some changes, so two updates can share one; what changed tells them apart. */
function changeKey(body: JsonObject): string {
  if (body.updatedFrom === undefined) return "";
  return `:${createHash("sha256").update(JSON.stringify(body.updatedFrom)).digest("hex").slice(0, 16)}`;
}

/** Linear workspace webhooks (Issue, Comment and the rest), signed with HMAC-SHA256 in `Linear-Signature`. */
export function linear(options: LinearOptions): SourcePack {
  const secretFor = readSecret("linear", options);
  const maxSkewMs = readSkew("linear", options.maxSkewMs, DEFAULTS.maxSkewMs);

  return {
    name: "linear",
    signed: secretFor !== undefined,

    verify(request) {
      if (secretFor === undefined) return;
      const secret = secretFor(request.tenant);
      const given = request.headers.get("linear-signature") ?? "";
      const expected = createHmac("sha256", secret).update(request.rawBody).digest();
      if (!/^[0-9a-fA-F]{64}$/.test(given) || !sameBytes(Buffer.from(given, "hex"), expected)) {
        throw new Refusal(
          "bad_signature",
          "The Linear-Signature header is missing or doesn't match the body. Check the webhook's signing secret.",
        );
      }
      let body: JsonObject;
      try {
        body = parseJsonObject(request.rawBody, "Linear");
      } catch {
        throw new Refusal("bad_request", "The Linear request body isn't a JSON object.");
      }
      const sentAt = body.webhookTimestamp;
      if (typeof sentAt !== "number" || Math.abs(request.now.getTime() - sentAt) > maxSkewMs) {
        throw new Refusal(
          "stale_timestamp",
          `The Linear webhookTimestamp is missing or more than ${maxSkewMs} ms from now. Check the server clock; replays are refused.`,
        );
      }
    },

    parse(request): IncomingEvent[] {
      const body = parseJsonObject(request.rawBody, "Linear");
      const delivery = request.headers.get("linear-delivery");
      const entity = text(body, "type");
      const action = text(body, "action");
      const data = child(body, "data");
      if (!delivery || !entity || !action || !data) {
        throw new Error("A Linear webhook needs a Linear-Delivery header and type, action and data.");
      }
      const kind = snake(entity);
      const url = text(body, "url");
      const id = text(data, "id");
      // Keyed on the issue's id: its identifier (ENG-123) changes when the issue moves team.
      const issueId =
        kind === "issue"
          ? id
          : kind === "comment"
            ? (text(data, "issueId") ?? text(child(data, "issue"), "id"))
            : undefined;
      const identifier =
        kind === "issue"
          ? (text(data, "identifier") ?? identifierFromUrl(url))
          : kind === "comment"
            ? (text(child(data, "issue"), "identifier") ?? identifierFromUrl(url))
            : undefined;
      const subject = issueId ? `linear:issue:${issueId}` : id ? `linear:${kind}:${id}` : undefined;
      // Only an event about the subject itself carries its version; a comment's updatedAt isn't its issue's.
      const ownSubject = kind !== "comment" || !issueId;
      const updatedAt = text(data, "updatedAt");
      const actor = actorOf(body);
      // Linear doesn't say whether a retry keeps its Linear-Delivery id, so retries dedupe on what they carry.
      const webhookId = text(body, "webhookId");
      // Something is created once, whatever its updatedAt says by the time a retry is sent.
      const change = action === "create" ? "" : updatedAt && `:${updatedAt}${changeKey(body)}`;
      const event: IncomingEvent = {
        sourceEventId:
          webhookId && id && change !== undefined
            ? `${webhookId}:${entity}:${action}:${id}${change}`
            : delivery,
        type: `linear.${kind}.${PAST[action] ?? action}`,
        // Intake integrations and bots post outside text: only a person's change is internal.
        trust: actor && !actor.isBot ? "internal" : "untrusted",
        occurredAt: toDate(body.createdAt) ?? toDate(body.webhookTimestamp) ?? request.now,
        payload: identifier ? { ...body, identifier } : body,
      };
      if (subject) {
        event.subject = subject;
        event.routeKey = subject;
      }
      // So an update that got here first (Linear retries for hours) can't make it stale.
      if (subject && ownSubject && updatedAt && action !== "create") event.subjectVersion = updatedAt;
      if (actor) event.actor = actor;
      return [event];
    },
  };
}
