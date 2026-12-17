import type { InboxEvent, IncomingEvent, JsonObject } from "@open-inbox/core";
import {
  fakeResend,
  fakeResendApi,
  newStandardSecret,
  RESEND_EMAIL_RECEIVED_SAMPLE,
  SVIX_TEST_VECTOR,
} from "@open-inbox/fakes";
import { resendInbound } from "@open-inbox/sources/resend-inbound";
import { describe, expect, it } from "vitest";
import { accept, NOW, refusal } from "./helpers.js";

const SECRET = newStandardSecret();
const API_KEY = "re_test_key";
const fake = fakeResend(SECRET);

function stored(event: IncomingEvent): InboxEvent {
  return {
    id: "e1",
    tenant: "default",
    source: "resend-inbound",
    sourceEventId: event.sourceEventId,
    type: event.type,
    subject: event.subject ?? null,
    actor: event.actor ?? null,
    trust: event.trust,
    urgency: "normal",
    occurredAt: event.occurredAt,
    receivedAt: NOW,
    payload: event.payload,
    routeKey: null,
    subjectVersion: null,
    status: "classifying",
    reason: null,
    rule: null,
    batchId: null,
    duplicates: 0,
    attempts: 0,
    notBefore: null,
  };
}

describe("resend-inbound", () => {
  const pack = resendInbound({ secret: SECRET, apiKey: API_KEY });

  it("refuses a request signed with another secret", async () => {
    const forged = fake.emailReceived({}, { at: NOW, signWith: newStandardSecret() });
    expect(await refusal(pack, forged)).toBe("bad_signature");
  });

  it("refuses a request without Svix headers", async () => {
    const plain = new Request("https://agent.test/", { method: "POST", body: "{}" });
    expect(await refusal(pack, plain)).toBe("bad_signature");
  });

  it("refuses a svix-timestamp more than 5 minutes off", async () => {
    expect(await refusal(pack, fake.emailReceived({}, { at: new Date(NOW.getTime() - 301_000) }))).toBe(
      "stale_timestamp",
    );
    expect(await refusal(pack, fake.emailReceived({}, { at: new Date(NOW.getTime() - 299_000) }))).toBe(
      "accepted",
    );
  });

  it("verifies Svix's published test vector", async () => {
    const vectorPack = resendInbound({ secret: SVIX_TEST_VECTOR.secret, apiKey: API_KEY });
    const request = new Request("https://agent.test/", {
      method: "POST",
      body: SVIX_TEST_VECTOR.body,
      headers: {
        "svix-id": SVIX_TEST_VECTOR.id,
        "svix-timestamp": String(SVIX_TEST_VECTOR.timestamp),
        "svix-signature": `v1,bm90IGl0 ${SVIX_TEST_VECTOR.signature}`,
      },
    });
    expect(await refusal(vectorPack, request, new Date(SVIX_TEST_VECTOR.timestamp * 1000))).toBe("accepted");
  });

  it("parses Resend's documented sample as untrusted, keyed by email_id", async () => {
    const [event] = await accept(pack, fake.request(RESEND_EMAIL_RECEIVED_SAMPLE, { at: NOW }));
    expect(event).toMatchObject({
      sourceEventId: "56761188-7520-42d8-8898-ff6fc54ce618",
      type: "resend.email.received",
      trust: "untrusted",
      actor: { email: "onboarding@resend.dev" },
      routeKey: "email:thread:111-222-333@email.example.com",
    });
  });

  it("trusts only a sender whose domain is listed", async () => {
    const trusting = resendInbound({ secret: SECRET, apiKey: API_KEY, trustedDomains: ["ServicePro.co"] });
    const [ours] = await accept(
      trusting,
      fake.emailReceived({ from: "Tim <tim@servicepro.co>" }, { at: NOW }),
    );
    const [lookalike] = await accept(
      trusting,
      fake.emailReceived({ from: "tim@servicepro.co.evil.test" }, { at: NOW }),
    );
    expect([ours?.trust, lookalike?.trust]).toEqual(["internal", "untrusted"]);
  });

  it("fetches the body in enrich with the API key, and drops the raw download link", async () => {
    const api = fakeResendApi(API_KEY, {
      "email-1": { text: "Hi, the invoice is wrong.", headers: { from: "x@client.test" } },
    });
    const enriching = resendInbound({ secret: SECRET, apiKey: API_KEY, fetch: api.fetch });
    const [event] = await accept(enriching, fake.emailReceived({ email_id: "email-1" }, { at: NOW }));
    const result = await enriching.enrich?.(stored(event!), {
      now: NOW,
      signal: new AbortController().signal,
    });
    const email = result?.payload?.email as JsonObject;
    expect(email.text).toBe("Hi, the invoice is wrong.");
    expect(email.raw).toBeUndefined();
    expect(api.calls).toEqual([
      { url: "https://api.resend.com/emails/receiving/email-1", method: "GET", authorized: true },
    ]);
  });

  it("throws from enrich when the API fails, so the engine retries", async () => {
    const enriching = resendInbound({ secret: SECRET, apiKey: "wrong", fetch: fakeResendApi(API_KEY).fetch });
    const [event] = await accept(enriching, fake.emailReceived({}, { at: NOW }));
    await expect(
      enriching.enrich?.(stored(event!), { now: NOW, signal: new AbortController().signal }),
    ).rejects.toThrow("401");
  });

  it("enrich can't raise trust, and lowers it when DMARC fails or the From header differs", async () => {
    const api = fakeResendApi(API_KEY, {
      outside: { headers: { from: "a@servicepro.co" } },
      spoofed: { authentication: { spf: "fail", dkim: "fail", dmarc: "fail" } },
      mismatch: { headers: { from: "CEO <ceo@elsewhere.test>" } },
      genuine: { headers: { from: "Tim <tim@servicepro.co>" } },
    });
    const enriching = resendInbound({
      secret: SECRET,
      apiKey: API_KEY,
      trustedDomains: ["servicepro.co"],
      fetch: api.fetch,
    });
    const run = async (emailId: string, from: string) => {
      const [event] = await accept(enriching, fake.emailReceived({ email_id: emailId, from }, { at: NOW }));
      const before = stored(event!);
      const result = await enriching.enrich?.(before, { now: NOW, signal: new AbortController().signal });
      return result?.trust ?? before.trust;
    };
    expect(await run("outside", "a@client.test")).toBe("untrusted");
    expect(await run("spoofed", "tim@servicepro.co")).toBe("untrusted");
    expect(await run("mismatch", "tim@servicepro.co")).toBe("untrusted");
    expect(await run("genuine", "tim@servicepro.co")).toBe("internal");
  });

  it("routes a reply onto its original's thread once enrich reads References", async () => {
    const api = fakeResendApi(API_KEY, {
      reply: {
        headers: {
          "In-Reply-To": "<second@mail.client.test>",
          References: "<111-222-333@email.example.com> <second@mail.client.test>",
        },
      },
    });
    const enriching = resendInbound({ secret: SECRET, apiKey: API_KEY, fetch: api.fetch });
    const [original] = await accept(enriching, fake.emailReceived({}, { at: NOW }));
    const [reply] = await accept(
      enriching,
      fake.emailReceived({ email_id: "reply", message_id: "<third@mail.client.test>" }, { at: NOW }),
    );
    const enriched = stored(reply!);
    enriched.payload =
      (await enriching.enrich?.(enriched, { now: NOW, signal: new AbortController().signal }))?.payload ??
      enriched.payload;
    expect(enriching.routeKey?.(stored(original!))).toBe("email:thread:111-222-333@email.example.com");
    expect(enriching.routeKey?.(enriched)).toBe("email:thread:111-222-333@email.example.com");
  });
});
