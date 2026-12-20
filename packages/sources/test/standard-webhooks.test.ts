import {
  fakeStandardWebhooks,
  newStandardSecret,
  STANDARD_WEBHOOKS_SAMPLE,
  SVIX_TEST_VECTOR,
} from "@dholliday3/open-inbox-fakes";
import { standardWebhooks } from "@dholliday3/open-inbox-sources/standard-webhooks";
import { describe, expect, it } from "vitest";
import { accept, NOW, refusal } from "./helpers.js";

const SECRET = newStandardSecret();
const fake = fakeStandardWebhooks(SECRET);

describe("standard-webhooks", () => {
  const pack = standardWebhooks({ name: "billing", secret: SECRET });

  it("refuses a bad signature, a v1a-only signature and a missing header", async () => {
    expect(
      await refusal(pack, fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: NOW, signWith: newStandardSecret() })),
    ).toBe("bad_signature");
    expect(await refusal(pack, fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: NOW, signature: "v1a,AAAA" }))).toBe(
      "bad_signature",
    );
    const request = fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: NOW });
    request.headers.delete("webhook-id");
    expect(await refusal(pack, request)).toBe("bad_signature");
  });

  it("refuses a webhook-timestamp more than 5 minutes off", async () => {
    expect(
      await refusal(pack, fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: new Date(NOW.getTime() + 301_000) })),
    ).toBe("stale_timestamp");
  });

  it("verifies Svix's published test vector under webhook- headers", async () => {
    const vectorPack = standardWebhooks({ name: "vector", secret: SVIX_TEST_VECTOR.secret });
    const request = fakeStandardWebhooks(SVIX_TEST_VECTOR.secret).send(SVIX_TEST_VECTOR.body, {
      id: SVIX_TEST_VECTOR.id,
      at: new Date(SVIX_TEST_VECTOR.timestamp * 1000),
    });
    expect(request.headers.get("webhook-signature")).toBe(SVIX_TEST_VECTOR.signature);
    expect(await refusal(vectorPack, request, new Date(SVIX_TEST_VECTOR.timestamp * 1000))).toBe("accepted");
  });

  it("parses the spec's sample with defaults: webhook-id, <name>.<type>, untrusted", async () => {
    const [event] = await accept(pack, fake.send(STANDARD_WEBHOOKS_SAMPLE, { id: "msg_1", at: NOW }));
    expect(event).toMatchObject({
      sourceEventId: "msg_1",
      type: "billing.example.event",
      trust: "untrusted",
      occurredAt: new Date("2022-11-03T20:26:10.344Z"),
      payload: STANDARD_WEBHOOKS_SAMPLE,
    });
  });

  it("lets toEvent map the body but never raise trust", async () => {
    const mapped = standardWebhooks({
      name: "billing",
      secret: SECRET,
      trust: "internal",
      toEvent: (body) => ({
        subject: `invoice:${String((body.data as { foo: string }).foo)}`,
        trust: undefined,
      }),
    });
    const lowering = standardWebhooks({
      name: "billing",
      secret: SECRET,
      trust: "internal",
      toEvent: () => ({ trust: "untrusted" }),
    });
    const [a] = await accept(mapped, fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: NOW }));
    const [b] = await accept(lowering, fake.send(STANDARD_WEBHOOKS_SAMPLE, { at: NOW }));
    expect([a?.subject, a?.trust, b?.trust]).toEqual(["invoice:bar", "internal", "untrusted"]);
  });

  it("refuses to build without a secret unless unsigned", () => {
    expect(() => standardWebhooks({ name: "billing" } as never)).toThrow(
      expect.objectContaining({ code: "config_error", fields: ["secret"] }),
    );
    expect(standardWebhooks({ name: "billing", allowUnsigned: true }).signed).toBe(false);
  });
});
