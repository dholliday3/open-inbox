import { fakePostHog, newStandardSecret, POSTHOG_SAMPLE } from "@dholliday3/open-inbox-fakes";
import { posthog } from "@dholliday3/open-inbox-sources/posthog";
import { describe, expect, it } from "vitest";
import { accept, NOW, refusal } from "./helpers.js";

const SECRET = "ph-shared-secret";

describe("posthog with a shared-secret header", () => {
  const pack = posthog({ secret: SECRET });
  const fake = fakePostHog(SECRET);

  it("refuses a wrong or missing secret header", async () => {
    expect(await refusal(pack, fake.event({}, { signWith: "ph-shared-secreT" }))).toBe("bad_signature");
    expect(await refusal(pack, fakePostHog(SECRET, { header: "x-other" }).event())).toBe("bad_signature");
  });

  it("parses PostHog's documented sample", async () => {
    const [event] = await accept(pack, fake.request(POSTHOG_SAMPLE));
    expect(event).toMatchObject({
      sourceEventId: "01934f2e-7b6a-7c3d-9e8f-0a1b2c3d4e5f",
      type: "posthog.$pageview",
      trust: "untrusted",
      occurredAt: new Date("2024-01-01T12:00:00Z"),
      actor: { id: "1234", name: "max@posthog.com" },
    });
  });

  it("routes by the routeKey option, else by event name", async () => {
    const custom = posthog({
      secret: SECRET,
      routeKey: (e) => `posthog:${e.event}:${String(e.properties.business_id)}`,
    });
    const request = () => fake.event({ event: "invoice_failed", properties: { business_id: 42 } });
    const [a] = await accept(custom, request());
    const [b] = await accept(pack, request());
    const asStored = (payload: typeof a) =>
      ({ payload: payload!.payload }) as Parameters<NonNullable<typeof pack.routeKey>>[0];
    expect(custom.routeKey?.(asStored(a))).toBe("posthog:invoice_failed:42");
    expect(pack.routeKey?.(asStored(b))).toBe("posthog:invoice_failed");
  });
});

describe("posthog with Standard Webhooks signing", () => {
  const secret = newStandardSecret();
  const pack = posthog({ secret, signing: "standard-webhooks" });
  const fake = fakePostHog(secret, { signing: "standard-webhooks" });

  it("refuses a bad signature and a stale timestamp", async () => {
    expect(await refusal(pack, fake.event({}, { at: NOW, signWith: newStandardSecret() }))).toBe(
      "bad_signature",
    );
    expect(await refusal(pack, fake.event({}, { at: new Date(NOW.getTime() - 301_000) }))).toBe(
      "stale_timestamp",
    );
  });

  it("accepts a correctly signed event", async () => {
    const [event] = await accept(pack, fake.event({ uuid: "u-1" }, { at: NOW }));
    expect(event?.sourceEventId).toBe("u-1");
  });
});
