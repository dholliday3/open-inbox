// Field names from Linear's "Webhooks" docs (https://linear.app/developers/webhooks); the docs show a Comment
// example only, so the Issue data follows Linear's Issue schema field names and is otherwise assumed.
import { randomUUID } from "node:crypto";
import type { JsonObject } from "@dholliday3/open-inbox-core";
import { linearSignature, webhookRequest } from "./sign.js";

export const LINEAR_ORGANIZATION_ID = "f0b7a1f6-9c5f-4b8e-8f53-0b6e2d8d2f11";

export const LINEAR_USER_ACTOR: JsonObject = {
  id: "0d1c4f0e-5a8b-4c2e-9f6d-6a1b2c3d4e5f",
  type: "user",
  name: "Ada Lovelace",
  email: "ada@example.com",
  url: "https://linear.app/acme/profiles/ada",
};

/** Linear's documented Comment create example, with its documented fields. */
export const LINEAR_COMMENT_SAMPLE: JsonObject = {
  action: "create",
  actor: LINEAR_USER_ACTOR,
  createdAt: "2026-12-17T08:59:58.000Z",
  data: {
    id: "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9",
    createdAt: "2026-12-17T08:59:58.000Z",
    updatedAt: "2026-12-17T08:59:58.000Z",
    archivedAt: null,
    body: "Reproduced on staging.",
    edited: false,
    issueId: "9e4a3b2c-1d0e-4f5a-8b7c-6d5e4f3a2b1c",
    userId: "0d1c4f0e-5a8b-4c2e-9f6d-6a1b2c3d4e5f",
  },
  url: "https://linear.app/acme/issue/LIN-1778/checkout-fails#comment-2174add1",
  type: "Comment",
  organizationId: LINEAR_ORGANIZATION_ID,
  webhookTimestamp: 1_797_498_000_000,
  webhookId: "000042e3-d123-4980-b49f-8e140eef9329",
};

export const LINEAR_ISSUE_DATA: JsonObject = {
  id: "9e4a3b2c-1d0e-4f5a-8b7c-6d5e4f3a2b1c",
  createdAt: "2026-12-17T08:59:00.000Z",
  updatedAt: "2026-12-17T08:59:00.000Z",
  archivedAt: null,
  number: 1778,
  identifier: "LIN-1778",
  title: "Checkout fails for saved cards",
  description: "Customers see a 500 on the last step.",
  priority: 1,
  priorityLabel: "Urgent",
  teamId: "5f2c8b7a-3e1d-4c9b-a0f6-1e2d3c4b5a69",
  stateId: "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
  creatorId: "0d1c4f0e-5a8b-4c2e-9f6d-6a1b2c3d4e5f",
  labelIds: [],
  url: "https://linear.app/acme/issue/LIN-1778/checkout-fails",
};

export interface FakeLinearOptions {
  /** When Linear sent it: `webhookTimestamp`. Default now. */
  at?: Date;
  /** `Linear-Delivery`. Default a new UUID. */
  delivery?: string;
  /** Sign with this secret instead, to forge a request. */
  signWith?: string;
}

export interface FakeLinear {
  issueCreated(data?: JsonObject, options?: FakeLinearOptions): Request;
  issueUpdated(data?: JsonObject, options?: FakeLinearOptions & { updatedFrom?: JsonObject }): Request;
  commentCreated(data?: JsonObject, options?: FakeLinearOptions): Request;
  /** Signs any body the way Linear does; `webhookTimestamp` is set from `at` unless the body has one. */
  request(body: JsonObject, options?: FakeLinearOptions): Request;
}

/** Builds Linear webhook requests signed exactly like Linear's. */
export function fakeLinear(secret: string): FakeLinear {
  const request = (body: JsonObject, options: FakeLinearOptions = {}) => {
    const full: JsonObject = { webhookTimestamp: (options.at ?? new Date()).getTime(), ...body };
    const raw = JSON.stringify(full);
    const entity = typeof full.type === "string" ? full.type : "Issue";
    return webhookRequest("linear", raw, {
      "user-agent": "Linear-Webhook",
      "linear-delivery": options.delivery ?? randomUUID(),
      "linear-event": entity,
      "linear-signature": linearSignature(options.signWith ?? secret, raw),
    });
  };
  const issue = (action: string, data: JsonObject, extra: JsonObject, options?: FakeLinearOptions) => {
    const merged = { ...LINEAR_ISSUE_DATA, ...data };
    return request(
      {
        action,
        actor: LINEAR_USER_ACTOR,
        createdAt: String(merged.updatedAt),
        data: merged,
        url: String(merged.url),
        type: "Issue",
        organizationId: LINEAR_ORGANIZATION_ID,
        webhookId: "000042e3-d123-4980-b49f-8e140eef9329",
        ...extra,
      },
      options,
    );
  };
  return {
    request,
    issueCreated: (data = {}, options) => issue("create", data, {}, options),
    issueUpdated: (data = {}, options = {}) =>
      issue("update", data, { updatedFrom: options.updatedFrom ?? { title: "Old title" } }, options),
    commentCreated(data = {}, options) {
      const { webhookTimestamp: _sent, ...sample } = LINEAR_COMMENT_SAMPLE;
      return request({ ...sample, data: { ...(sample.data as JsonObject), ...data } }, options);
    },
  };
}
