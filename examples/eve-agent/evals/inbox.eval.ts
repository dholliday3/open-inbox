import { createHmac, randomUUID } from "node:crypto";
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

const SECRET = "lin_wh_example_secret";
const ISSUE_ID = "9e4a3b2c-1d0e-4f5a-8b7c-6d5e4f3a2b1c";
const ROUTE = `linear:issue:${ISSUE_ID}`;
const ACTOR = {
  id: "0d1c4f0e-5a8b-4c2e-9f6d-6a1b2c3d4e5f",
  type: "user",
  name: "Dana Reyes",
  email: "dana@example.com",
};

/** Signs a body the way Linear does: HMAC-SHA256 of the raw body, hex, in Linear-Signature. */
function linearRequest(body: Record<string, unknown>, secret = SECRET): RequestInit {
  const raw = JSON.stringify({ webhookTimestamp: Date.now(), ...body });
  return {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "linear-delivery": randomUUID(),
      "linear-event": String(body.type),
      "linear-signature": createHmac("sha256", secret).update(raw).digest("hex"),
    },
  };
}

const issue = (updatedAt: string) => ({
  action: "create",
  type: "Issue",
  actor: ACTOR,
  createdAt: updatedAt,
  webhookId: randomUUID(),
  organizationId: "f0b7a1f6-9c5f-4b8e-8f53-0b6e2d8d2f11",
  url: "https://linear.app/acme/issue/LIN-1778/checkout-fails",
  data: {
    id: ISSUE_ID,
    identifier: "LIN-1778",
    title: "Checkout fails",
    priority: 1,
    createdAt: updatedAt,
    updatedAt,
    url: "https://linear.app/acme/issue/LIN-1778/checkout-fails",
  },
});

const comment = (updatedAt: string) => ({
  action: "create",
  type: "Comment",
  actor: ACTOR,
  createdAt: updatedAt,
  webhookId: randomUUID(),
  organizationId: "f0b7a1f6-9c5f-4b8e-8f53-0b6e2d8d2f11",
  url: "https://linear.app/acme/issue/LIN-1778/checkout-fails#comment-1",
  data: {
    id: randomUUID(),
    body: "Still failing for me.",
    issueId: ISSUE_ID,
    createdAt: updatedAt,
    updatedAt,
  },
});

interface State {
  route: { sessionId: string | null } | null;
  batches: Array<{ status: string; sessionId: string | null }>;
  events: Array<{ type: string; status: string }>;
  sentToLab: Array<{ recipient: string; body: string }>;
}

export default defineEval({
  description:
    "A Linear issue starts a session; a comment on it continues that session and the agent sends through the outbox.",
  timeoutMs: 120_000,
  async test(t) {
    const state = async (): Promise<State> =>
      (await (
        await t.target.fetch(`/eve/v1/lab/state?routeKey=${encodeURIComponent(ROUTE)}`)
      ).json()) as State;
    const until = async (done: (s: State) => boolean): Promise<State> => {
      for (let i = 0; i < 120; i++) {
        const s = await state();
        if (done(s)) return s;
        await new Promise((r) => setTimeout(r, 500));
      }
      return state();
    };

    const forged = await t.target.fetch(
      "/eve/v1/inbox/linear",
      linearRequest(issue(new Date().toISOString()), "wrong"),
    );
    t.check(forged.status, equals(401)).gate().label("forged-401");

    const first = await t.target.fetch(
      "/eve/v1/inbox/linear",
      linearRequest(issue(new Date().toISOString())),
    );
    t.check(first.status, equals(200)).gate().label("issue-accepted");
    const afterIssue = await until((s) => s.batches.some((b) => b.status === "delivered"));
    const sessionId = afterIssue.route?.sessionId ?? "";
    const session = t.target.attach(sessionId);
    await session.nextTurn();

    await t.target.fetch("/eve/v1/inbox/linear", linearRequest(comment(new Date().toISOString())));
    const afterComment = await until((s) => s.batches.filter((b) => b.status === "delivered").length === 2);
    await session.nextTurn();

    session.succeeded();
    session.calledTool("inbox__send");
    const sessions = [...new Set(afterComment.batches.map((b) => b.sessionId))];
    t.check(sessions, equals([sessionId]))
      .gate()
      .label("one-session");
    t.check(sessionId.length > 0, equals(true))
      .gate()
      .label("session-recorded");
    // Read after the turn: the send happens inside it.
    const afterTurn = await until((s) => s.sentToLab.length > 0);
    t.check(afterTurn.sentToLab.length, equals(1)).gate().label("one-outbox-send");
  },
});
