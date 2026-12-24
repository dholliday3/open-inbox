// Format: GitHub docs, "Webhook events and payloads" and "Validating webhook deliveries" (https://docs.github.com/en/webhooks).
import { createHmac } from "node:crypto";
import {
  type Actor,
  type IncomingEvent,
  type JsonObject,
  type JsonValue,
  Refusal,
  type SourcePack,
} from "@dholliday3/open-inbox-core";
import {
  child,
  isObject,
  parseJsonObject,
  readSecret,
  type SecretOptions,
  sameBytes,
  text,
  toDate,
} from "./util.js";

export type GitHubOptions = SecretOptions;

/** The parts of a payload that people write, each with its writer's `author_association`. */
const WRITTEN = ["issue", "pull_request", "discussion", "comment", "review", "answer"];

/** Associations that can't be had without being let in to the repository or its organization. */
const INSIDERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Where a payload says when things happened. The latest is when this event did. */
const TIMED = [...WRITTEN, "workflow_run", "workflow_job", "check_suite", "check_run", "release"];
const TIMES = ["created_at", "updated_at", "submitted_at", "started_at", "completed_at", "published_at"];

const API_URL = /^https:\/\/(?:api\.github\.com|api\.[^/]+\.ghe\.com|[^/]+\/api\/v3)(?:\/|$)/;
const DROPPED_KEYS = new Set([
  "node_id",
  "_links",
  "gravatar_id",
  "avatar_url",
  "git_url",
  "ssh_url",
  "svn_url",
  "clone_url",
]);
/** Set by whoever dispatched the event, not by GitHub, so kept as sent. */
const VERBATIM_KEYS = new Set(["client_payload", "inputs"]);

/** Drops GitHub's API links and opaque ids: most of a payload's bytes, and nothing a rule or a model reads. */
function trim(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(trim);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, v]) =>
          !DROPPED_KEYS.has(key) &&
          !((key === "url" || key.endsWith("_url")) && typeof v === "string" && API_URL.test(v)),
      )
      .map(([key, v]) => [key, VERBATIM_KEYS.has(key) ? v : trim(v)]),
  );
}

function idOf(object: JsonObject | undefined): number | undefined {
  return typeof object?.id === "number" ? object.id : undefined;
}

function numberOf(object: JsonObject | undefined): number | undefined {
  return typeof object?.number === "number" ? object.number : undefined;
}

function actorOf(body: JsonObject): Actor | undefined {
  const sender = child(body, "sender");
  if (!sender) return undefined;
  const actor: Actor = {};
  const id = idOf(sender);
  const name = text(sender, "login");
  if (id !== undefined) actor.id = String(id);
  if (name) actor.name = name;
  actor.isBot = text(sender, "type") !== "User";
  return actor;
}

/** Everything a person wrote in this event came from someone let in to the repository. */
function writtenByInsiders(body: JsonObject): boolean {
  // An insider can open a pull request for a stranger's fork, which brings the stranger's names and code.
  const pullRequest = child(body, "pull_request");
  const repoOf = (side: string) => idOf(child(child(pullRequest, side), "repo"));
  if (pullRequest && (repoOf("head") === undefined || repoOf("head") !== repoOf("base"))) return false;
  const comments = child(body, "thread")?.comments;
  const written = [
    ...WRITTEN.map((key) => child(body, key)).filter((part) => part !== undefined),
    ...(Array.isArray(comments) ? comments.filter(isObject) : []),
  ];
  return (
    written.length > 0 && written.every((part) => INSIDERS.has(text(part, "author_association") ?? "none"))
  );
}

/** The one pull request a CI event is for. GitHub lists none for a fork's. */
function onlyPullRequest(ci: JsonObject, repoId: number): number | undefined {
  const list = Array.isArray(ci.pull_requests) ? ci.pull_requests.filter(isObject) : [];
  const [only] = list;
  if (list.length !== 1 || idOf(child(child(only, "base"), "repo")) !== repoId) return undefined;
  return numberOf(only);
}

interface Subject {
  subject: string;
  /** `owner/repo#12`, for people and rules. */
  identifier?: string;
}

/** What an event is about, keyed on the repository's id: its name changes when it's renamed or moved. */
function subjectOf(event: string, body: JsonObject): Subject | undefined {
  const repo = child(body, "repository");
  const repoId = idOf(repo);
  if (repoId === undefined) {
    const org = idOf(child(body, "organization"));
    return org === undefined ? undefined : { subject: `github:org:${org}` };
  }
  const numbered = (kind: string, number: number): Subject => {
    const fullName = text(repo, "full_name");
    return {
      subject: `github:${kind}:${repoId}#${number}`,
      ...(fullName ? { identifier: `${fullName}#${number}` } : {}),
    };
  };

  const issue = child(body, "issue");
  const pullRequest = numberOf(child(body, "pull_request"));
  if (pullRequest !== undefined) return numbered("pull_request", pullRequest);
  const issueNumber = numberOf(issue);
  // A pull request's timeline comments arrive as issue_comment, with `issue.pull_request` set.
  if (issueNumber !== undefined)
    return numbered(child(issue, "pull_request") ? "pull_request" : "issue", issueNumber);
  const discussion = numberOf(child(body, "discussion"));
  if (discussion !== undefined) return numbered("discussion", discussion);

  // workflow_job names a fork's branch without saying it's a fork's, so its jobs stay with their run.
  const runId = child(body, "workflow_job")?.run_id;
  if (typeof runId === "number") return { subject: `github:workflow_run:${runId}` };
  const ci =
    child(body, "workflow_run") ??
    child(body, "check_suite") ??
    child(child(body, "check_run"), "check_suite");
  if (ci) {
    const number = onlyPullRequest(ci, repoId);
    if (number !== undefined) return numbered("pull_request", number);
    const branch = text(ci, "head_branch");
    if (branch) return { subject: `github:branch:${idOf(child(ci, "head_repository")) ?? repoId}:${branch}` };
  }

  const release = idOf(child(body, "release"));
  if (release !== undefined) return { subject: `github:release:${release}` };
  const ref = text(body, "ref");
  const pushed = event === "push" ? /^refs\/(heads|tags)\/(.+)$/.exec(ref ?? "") : null;
  if (pushed) return { subject: `github:${pushed[1] === "tags" ? "tag" : "branch"}:${repoId}:${pushed[2]}` };
  const refType = text(body, "ref_type");
  if (ref && (refType === "branch" || refType === "tag"))
    return { subject: `github:${refType}:${repoId}:${ref}` };
  return { subject: `github:repo:${repoId}` };
}

function happenedAt(body: JsonObject): Date | undefined {
  const times = TIMED.flatMap((key) => TIMES.map((field) => toDate(child(body, key)?.[field])));
  const latest = Math.max(...times.map((time) => time?.getTime() ?? 0));
  return latest > 0 ? new Date(latest) : undefined;
}

/**
 * GitHub repository, organization and App webhooks, signed with HMAC-SHA256 in `X-Hub-Signature-256`. Events are
 * named `github.<event>.<action>`, as GitHub's docs name them: `github.issues.opened`, `github.push`.
 */
export function github(options: GitHubOptions): SourcePack {
  const secretFor = readSecret("github", options);

  return {
    name: "github",
    signed: secretFor !== undefined,

    verify(request) {
      if (secretFor === undefined) return;
      const secret = secretFor(request.tenant);
      const given = /^sha256=([0-9a-f]{64})$/i.exec(request.headers.get("x-hub-signature-256") ?? "")?.[1];
      const expected = createHmac("sha256", secret).update(request.rawBody).digest();
      if (given === undefined || !sameBytes(Buffer.from(given, "hex"), expected)) {
        throw new Refusal(
          "bad_signature",
          "The X-Hub-Signature-256 header is missing or doesn't match the body. Check the webhook's secret.",
        );
      }
    },

    parse(request): IncomingEvent[] {
      const event = request.headers.get("x-github-event") ?? "";
      const delivery = request.headers.get("x-github-delivery");
      if (!delivery || !/^[a-z0-9_]+$/.test(event)) {
        throw new Refusal(
          "bad_request",
          "A GitHub webhook needs the X-GitHub-Event and X-GitHub-Delivery headers.",
        );
      }
      let body: JsonObject;
      try {
        body = parseJsonObject(request.rawBody, "GitHub");
      } catch {
        throw new Refusal(
          "bad_request",
          "The GitHub request body isn't a JSON object. Set the webhook's content type to application/json.",
        );
      }
      // Sent once, when a webhook is made, to see that something answers.
      if (event === "ping") return [];

      const action = text(body, "action");
      const actor = actorOf(body);
      const about = subjectOf(event, body);
      const payload = trim(body) as JsonObject;
      return [
        {
          // GitHub's redelivery of an event keeps this id.
          sourceEventId: delivery,
          type: `github.${event}${action ? `.${action}` : ""}`,
          trust: actor?.isBot === false && writtenByInsiders(body) ? "internal" : "untrusted",
          // GitHub doesn't promise order, so a batch is put in order by when things happened.
          occurredAt: happenedAt(body) ?? request.now,
          payload: about?.identifier ? { ...payload, identifier: about.identifier } : payload,
          ...(about ? { subject: about.subject, routeKey: about.subject } : {}),
          ...(actor ? { actor } : {}),
        },
      ];
    },
  };
}
