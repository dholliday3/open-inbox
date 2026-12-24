import { callbackRuntime, type DeliveryInput, memoryStorage, openInbox } from "@dholliday3/open-inbox-core";
import {
  fakeGitHub,
  GITHUB_ISSUE,
  GITHUB_PULL_REQUEST,
  GITHUB_SENDER,
  GITHUB_WORKFLOW_RUN,
  githubSignature,
} from "@dholliday3/open-inbox-fakes";
import { github } from "@dholliday3/open-inbox-sources/github";
import { describe, expect, it } from "vitest";
import { accept, fixedClock, refusal } from "./helpers.js";

const SECRET = "github_test_secret";
const pack = github({ secret: SECRET });
const fake = fakeGitHub(SECRET);
const ISSUE = "github:issue:186853002#12";
const PULL_REQUEST = "github:pull_request:186853002#34";
const STRANGER = { author_association: "NONE" };

describe("github", () => {
  it("accepts GitHub's documented signature test value", async () => {
    // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries#testing-the-webhook-payload-validation
    const request = new Request("https://agent.test/", {
      method: "POST",
      body: "Hello, World!",
      headers: {
        "x-hub-signature-256": "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
      },
    });
    expect(await refusal(github({ secret: "It's a Secret to Everybody" }), request)).toBe("accepted");
  });

  it("refuses another secret's signature, a body changed after signing, and the old SHA-1 header alone", async () => {
    expect(await refusal(pack, fake.issueOpened({}, { signWith: "other" }))).toBe("bad_signature");
    const signed = fake.issueOpened();
    const body = (await signed.text()).replace("Checkout fails", "Checkout works");
    expect(
      await refusal(pack, new Request(signed.url, { method: "POST", body, headers: signed.headers })),
    ).toBe("bad_signature");
    const old = fake.issueOpened();
    old.headers.delete("x-hub-signature-256");
    old.headers.set("x-hub-signature", "sha1=0000000000000000000000000000000000000000");
    expect(await refusal(pack, old)).toBe("bad_signature");
  });

  it("names the event as GitHub's docs do, and drops API links but keeps the ones a person opens and node ids", async () => {
    const [event] = await accept(pack, fake.issueOpened({}, { delivery: "d-1" }));
    expect(event).toMatchObject({
      sourceEventId: "d-1",
      type: "github.issues.opened",
      subject: ISSUE,
      routeKey: ISSUE,
      trust: "internal",
      actor: { id: "21031067", name: "ada", isBot: false },
      occurredAt: new Date("2026-12-17T08:59:00Z"),
      payload: { identifier: "acme/shop#12", issue: { html_url: "https://github.com/acme/shop/issues/12" } },
    });
    expect(JSON.stringify(event?.payload)).not.toMatch(/api\.github\.com|clone_url/);
    const [review] = await accept(pack, fake.pullRequest("opened"));
    expect(review?.payload).toMatchObject({ pull_request: { node_id: GITHUB_PULL_REQUEST.node_id } });
    const dispatched = { url: "https://api.github.com/x", node_id: "1", git_url: "g" };
    const [own] = await accept(
      pack,
      fake.event("repository_dispatch", { action: "go", client_payload: dispatched }),
    );
    expect(own?.payload.client_payload).toEqual(dispatched);
  });

  it("puts a pull request, its comments, its reviews and its CI on one route", async () => {
    const requests = [
      fake.pullRequest("opened"),
      fake.issueComment(
        {},
        { number: 34, pull_request: { html_url: "https://github.com/acme/shop/pull/34" } },
      ),
      fake.event("pull_request_review", {
        action: "submitted",
        review: {
          body: "Looks right.",
          state: "approved",
          user: GITHUB_SENDER,
          author_association: "MEMBER",
        },
        pull_request: GITHUB_PULL_REQUEST,
      }),
      fake.workflowRunCompleted(),
      fake.event("check_run", {
        action: "completed",
        check_run: {
          conclusion: "failure",
          check_suite: {
            id: 118578147,
            head_branch: "retry-cards",
            pull_requests: GITHUB_WORKFLOW_RUN.pull_requests ?? [],
          },
        },
      }),
    ];
    for (const request of requests) {
      const [event] = await accept(pack, request);
      expect(event?.routeKey, event?.type).toBe(PULL_REQUEST);
    }
  });

  it("keeps CI on a branch with that branch, and off it when it's a fork's or can't be told", async () => {
    const run = { pull_requests: [], head_branch: "main" };
    const [own] = await accept(pack, fake.workflowRunCompleted(run));
    const [fork] = await accept(pack, fake.workflowRunCompleted({ ...run, head_repository: { id: 999 } }));
    const [push] = await accept(pack, fake.event("push", { ref: "refs/heads/main", commits: [] }));
    // A pull request from main into a release branch doesn't take over main's CI.
    const [releasing] = await accept(pack, fake.workflowRunCompleted({ head_branch: "main" }));
    const [suite] = await accept(
      pack,
      fake.event("check_suite", { check_suite: { id: 7, head_branch: "main", pull_requests: [] } }),
    );
    expect([own, fork, push, releasing, suite].map((event) => event?.routeKey)).toEqual([
      "github:branch:186853002:main",
      "github:branch:999:main",
      "github:branch:186853002:main",
      "github:branch:186853002:main",
      "github:check_suite:7",
    ]);
  });

  it("marks anything a stranger or a bot could have written untrusted, whoever triggered the event", async () => {
    const fork = { ...(GITHUB_PULL_REQUEST.head as object), repo: { id: 999 } };
    const untrusted = {
      "a stranger's issue, labelled by a member": fake.event("issues", {
        action: "labeled",
        issue: { number: 12, title: "Free money", user: GITHUB_SENDER, ...STRANGER },
      }),
      "a stranger's comment on a member's issue": fake.issueComment(STRANGER),
      "a member's comment on a stranger's issue": fake.issueComment({}, STRANGER),
      "an issue with no association": fake.issueOpened({ author_association: null }),
      "a stranger's comment in a thread": fake.event("pull_request_review_thread", {
        action: "resolved",
        pull_request: GITHUB_PULL_REQUEST,
        thread: { comments: [{ body: "x", user: GITHUB_SENDER, ...STRANGER }] },
      }),
      "a pull request from a fork": fake.pullRequest("opened", { head: fork }),
      "a stranger's answer, unmarked by a member": fake.event("discussion", {
        action: "unanswered",
        discussion: { number: 4, user: GITHUB_SENDER, author_association: "OWNER" },
        old_answer: { body: "x", user: GITHUB_SENDER, ...STRANGER },
      }),
      "a bot's issue, labelled by a member": fake.issueOpened({
        user: { login: "helper[bot]", type: "Bot" },
      }),
      "an issue its owner moved here from a stranger's repository": fake.event("issues", {
        action: "opened",
        issue: GITHUB_ISSUE,
        changes: {
          old_issue: {
            ...GITHUB_ISSUE,
            author_association: "OWNER",
            repository_url: "https://api.github.com/repos/stranger/evil",
          },
        },
      }),
      "a member's issue, linked to one elsewhere": fake.event("issue_dependencies", {
        action: "blocking_added",
        blocking_issue: GITHUB_ISSUE,
      }),
      "text an app posted as a member": fake.issueComment({ performed_via_github_app: { slug: "sync" } }),
      "a bot's comment": fake.event("issue_comment", {
        action: "created",
        issue: { number: 12, user: GITHUB_SENDER, author_association: "MEMBER" },
        comment: { body: "x", user: GITHUB_SENDER, author_association: "MEMBER" },
        sender: { id: 1, login: "helper[bot]", type: "Bot" },
      }),
      "a push, which carries commit messages": fake.event("push", { ref: "refs/heads/main", commits: [] }),
      "a CI run, which carries a branch name and a title": fake.workflowRunCompleted(),
    };
    for (const [what, request] of Object.entries(untrusted)) {
      const [event] = await accept(pack, request);
      expect(event?.trust, what).toBe("untrusted");
    }
  });

  it("records a redelivery once, answers a ping, and delivers a burst on one pull request as one turn in order", async () => {
    const deliveries: DeliveryInput[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async (input) => void deliveries.push(input)),
      production: true,
      clock: fixedClock(),
      defaultAction: "keep",
      rules: [
        {
          name: "ci-failed",
          match: { type: "github.workflow_run.completed", "payload.workflow_run.conclusion": "failure" },
          then: "deliver",
        },
        {
          name: "pull-requests",
          match: { type: "github.pull_request.*", "payload.identifier": "acme/shop#*" },
          then: "deliver",
        },
      ],
      batch: { settleMs: 0, maxWaitMs: 0 },
      autoDrain: false,
    });
    const send = async (request: Request) => {
      const response = await inbox.handle(request, { source: "github" });
      return [response.status, ((await response.json()) as { accepted?: number }).accepted];
    };
    expect(await send(fake.event("ping", { zen: "Keep it logically awesome.", hook_id: 1 }))).toEqual([
      200, 0,
    ]);
    // GitHub doesn't promise order: the failed run gets here before the pull request it ran for.
    expect(await send(fake.workflowRunCompleted())).toEqual([200, 1]);
    expect(await send(fake.pullRequest("opened", {}, { delivery: "pr" }))).toEqual([200, 1]);
    expect(await send(fake.pullRequest("opened", {}, { delivery: "pr" }))).toEqual([200, 0]);
    expect(await send(fake.issueOpened())).toEqual([200, 1]);
    await inbox.process();
    await inbox.drain({ routeKey: PULL_REQUEST });
    expect(deliveries.map((d) => d.events.map((e) => e.type))).toEqual([
      ["github.pull_request.opened", "github.workflow_run.completed"],
    ]);
    const { events } = await inbox.inspect({ status: ["kept"] });
    expect(events.map((e) => e.type)).toEqual(["github.issues.opened"]);
  });

  it("says to set the content type when GitHub sends a form", async () => {
    const raw = `payload=${encodeURIComponent("{}")}`;
    const signed = fake.event("push", {});
    signed.headers.set("x-hub-signature-256", githubSignature(SECRET, raw));
    const form = new Request(signed.url, { method: "POST", body: raw, headers: signed.headers });
    await expect(accept(pack, form)).rejects.toThrow(/content type to application\/json/);
  });
});
