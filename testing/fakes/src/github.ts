// From GitHub's "Webhook events and payloads" docs and the examples in @octokit/webhooks-examples: their field names
// and shapes, cut to what open-inbox reads and a few fields it drops, with invented people and repositories.
import { randomUUID } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import { githubSignature, webhookRequest } from "./sign.js";

export const GITHUB_REPOSITORY: JsonObject = {
  id: 186853002,
  node_id: "MDEwOlJlcG9zaXRvcnkxODY4NTMwMDI=",
  name: "shop",
  full_name: "acme/shop",
  private: true,
  default_branch: "main",
  html_url: "https://github.com/acme/shop",
  url: "https://api.github.com/repos/acme/shop",
  issues_url: "https://api.github.com/repos/acme/shop/issues{/number}",
  clone_url: "https://github.com/acme/shop.git",
};

export const GITHUB_SENDER: JsonObject = {
  login: "ada",
  id: 21031067,
  type: "User",
  avatar_url: "https://avatars.githubusercontent.com/u/21031067?v=4",
  html_url: "https://github.com/ada",
};

export const GITHUB_ISSUE: JsonObject = {
  id: 444500041,
  number: 12,
  title: "Checkout fails for saved cards",
  body: "Customers see a 500 on the last step.",
  state: "open",
  labels: [{ id: 1362934389, name: "bug" }],
  user: GITHUB_SENDER,
  author_association: "MEMBER",
  created_at: "2026-12-17T08:59:00Z",
  updated_at: "2026-12-17T08:59:00Z",
  html_url: "https://github.com/acme/shop/issues/12",
  url: "https://api.github.com/repos/acme/shop/issues/12",
  repository_url: "https://api.github.com/repos/acme/shop",
};

const REPO_REF: JsonObject = { id: 186853002, name: "shop", url: "https://api.github.com/repos/acme/shop" };

export const GITHUB_PULL_REQUEST: JsonObject = {
  id: 279147437,
  number: 34,
  title: "Retry saved cards",
  body: "Fixes #12.",
  state: "open",
  draft: false,
  node_id: "PR_kwDOCyPqWs5",
  user: GITHUB_SENDER,
  author_association: "MEMBER",
  created_at: "2026-12-17T08:59:10Z",
  updated_at: "2026-12-17T08:59:20Z",
  html_url: "https://github.com/acme/shop/pull/34",
  url: "https://api.github.com/repos/acme/shop/pulls/34",
  _links: { self: { href: "https://api.github.com/repos/acme/shop/pulls/34" } },
  head: { ref: "retry-cards", sha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821", repo: REPO_REF },
  base: { ref: "main", sha: "f95f852bd8fca8fcc58a9a2d6c842781e32a215e", repo: REPO_REF },
};

export const GITHUB_WORKFLOW_RUN: JsonObject = {
  id: 1587419894,
  name: "ci",
  display_title: "Retry saved cards",
  event: "pull_request",
  status: "completed",
  conclusion: "failure",
  head_branch: "retry-cards",
  head_repository: REPO_REF,
  pull_requests: [
    {
      id: 279147437,
      number: 34,
      head: { ref: "retry-cards", repo: REPO_REF },
      base: { ref: "main", repo: REPO_REF },
    },
  ],
  created_at: "2026-12-17T08:59:21Z",
  updated_at: "2026-12-17T08:59:50Z",
  html_url: "https://github.com/acme/shop/actions/runs/1587419894",
  logs_url: "https://api.github.com/repos/acme/shop/actions/runs/1587419894/logs",
};

export interface FakeGitHubOptions {
  /** `X-GitHub-Delivery`. Default a new UUID; a redelivery keeps the first one's. */
  delivery?: string;
  /** Sign with this secret instead, to forge a request. */
  signWith?: string;
}

export interface FakeGitHub {
  /** Any event: `X-GitHub-Event`, and a body to which the repository and sender are added unless it has them. */
  event(name: string, body: JsonObject, options?: FakeGitHubOptions): Request;
  issueOpened(issue?: JsonObject, options?: FakeGitHubOptions): Request;
  /** A comment on an issue, or on a pull request's timeline with `issue.pull_request` set. */
  issueComment(comment?: JsonObject, issue?: JsonObject, options?: FakeGitHubOptions): Request;
  pullRequest(action: string, pullRequest?: JsonObject, options?: FakeGitHubOptions): Request;
  workflowRunCompleted(run?: JsonObject, options?: FakeGitHubOptions): Request;
}

/** Builds GitHub webhook requests signed exactly like GitHub's. */
export function fakeGitHub(secret: string): FakeGitHub {
  const event: FakeGitHub["event"] = (name, body, options = {}) => {
    const raw = JSON.stringify({ repository: GITHUB_REPOSITORY, sender: GITHUB_SENDER, ...body });
    return webhookRequest("github", raw, {
      "user-agent": "GitHub-Hookshot/044aadd",
      "x-github-event": name,
      "x-github-delivery": options.delivery ?? randomUUID(),
      "x-hub-signature-256": githubSignature(options.signWith ?? secret, raw),
    });
  };
  return {
    event,
    issueOpened: (issue = {}, options) =>
      event("issues", { action: "opened", issue: { ...GITHUB_ISSUE, ...issue } }, options),
    issueComment: (comment = {}, issue = {}, options) =>
      event(
        "issue_comment",
        {
          action: "created",
          issue: { ...GITHUB_ISSUE, ...issue },
          comment: {
            id: 492700400,
            body: "Reproduced on staging.",
            user: GITHUB_SENDER,
            author_association: "MEMBER",
            created_at: "2026-12-17T08:59:30Z",
            updated_at: "2026-12-17T08:59:30Z",
            html_url: "https://github.com/acme/shop/issues/12#issuecomment-492700400",
            ...comment,
          },
        },
        options,
      ),
    pullRequest: (action, pullRequest = {}, options) =>
      event("pull_request", { action, pull_request: { ...GITHUB_PULL_REQUEST, ...pullRequest } }, options),
    workflowRunCompleted: (run = {}, options) =>
      event(
        "workflow_run",
        { action: "completed", workflow_run: { ...GITHUB_WORKFLOW_RUN, ...run } },
        options,
      ),
  };
}
