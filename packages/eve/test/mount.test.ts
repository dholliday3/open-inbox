import { memoryStorage } from "@dholliday3/open-inbox-core";
import { memoryOutboxStorage } from "@dholliday3/open-inbox-outbox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newStandardSecret } from "../../../testing/fakes/src/sign.js";
import { fakeStandardWebhooks } from "../../../testing/fakes/src/standard-webhooks.js";
import { recorder } from "../../outbox/test/helpers.js";
import type { InboxExtensionConfig } from "../extension/lib/config.ts";

const destination = () => ({ channel: {} as never, target: {} });

/** Mounts the extension in a fresh copy of the package, as eve does with the mount file. */
async function mount(config: Partial<InboxExtensionConfig>) {
  const extension = (await import("../extension/extension.ts")).default;
  extension({ sources: {}, destination, ...config });
  return {
    ready: (await import("../extension/lib/inbox.ts")).ready,
    channel: (await import("../extension/channels/inbox.ts")).default,
  };
}

beforeEach(() => vi.resetModules());

describe("the mounted extension", () => {
  it("lets another copy of the package answer an approval, on an agent with an outbox and no sources", async () => {
    const email = recorder("email");
    const onReady = vi.fn();
    await mount({
      onReady,
      outbox: {
        storage: memoryOutboxStorage(),
        destinations: { email: email.dispatcher },
        approve: async () => "pending",
      },
    });
    vi.resetModules();
    const { mountedOutbox } = await import("../extension/lib/outbox.ts");
    const outbox = await mountedOutbox();
    expect(onReady).toHaveBeenCalledExactlyOnceWith({ inbox: null, outbox });
    const { id } = await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "S",
      body: "B",
      idempotencyKey: "1",
    });
    await outbox.dispatch();
    await outbox.decide({ id, answer: "yes" });
    expect(email.calls).toHaveLength(1);
  });

  it("offers the send tool from a copy the mount didn't configure, as eve 1.27's dev server runs it", async () => {
    await mount({
      outbox: {
        storage: memoryOutboxStorage(),
        destinations: { slack: recorder("slack").dispatcher },
      },
    });
    vi.resetModules();
    const { default: definition } = await import("../extension/tools/send.ts");
    const [dynamic] = Object.getOwnPropertySymbols(definition);
    const make = (definition as unknown as Record<symbol, () => unknown>)[dynamic as symbol];
    expect(make?.()).toMatchObject({ send: expect.anything() });
  });

  it("serves every source name a pack accepts, and answers 404 to the rest", async () => {
    const secret = newStandardSecret();
    const { channel } = await mount({
      storage: memoryStorage(),
      serverless: false,
      sources: { standardWebhooks: [{ name: "My_app", secret }] },
    });
    const route = channel.routes[0] as unknown as {
      handler: (request: Request, ctx: unknown) => Promise<Response>;
    };
    const post = async (source: string) =>
      (
        await route.handler(fakeStandardWebhooks(secret).send({ type: "ping" }), {
          params: { source },
          waitUntil: () => {},
          to: () => {},
          attachSession: () => {},
        })
      ).status;
    expect([await post("My_app"), await post("other"), await post("../x")]).toEqual([200, 404, 404]);
  });

  it("leaves out a source whose secret isn't set, and serves the ones that have theirs", async () => {
    const { ready } = await mount({
      storage: memoryStorage(),
      sources: { linear: { secret: undefined }, github: { secret: "s" }, posthog: { secret: "s" } },
    });
    const { inbox } = await ready();
    const status = async (source: string) =>
      (await inbox?.handle(new Request("https://a.test/", { method: "POST", body: "{}" }), { source }))
        ?.status;
    expect([await status("linear"), await status("github"), await status("posthog")]).toEqual([
      404, 401, 401,
    ]);
  });

  it("tries again after the database was down, and keeps answering a config mistake without trying", async () => {
    const connect = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const sources = { linear: { secret: "s" } };
    const down = await mount({ pool: { connect } as never, sources });
    await expect(down.ready()).rejects.toThrow("ECONNREFUSED");
    await expect(down.ready()).rejects.toThrow("ECONNREFUSED");
    expect(connect).toHaveBeenCalledTimes(2);

    vi.resetModules();
    const wrong = await mount({ storage: memoryStorage(), sources, batch: { settleMs: -1 } });
    const first = await wrong.ready().catch((error: unknown) => error);
    expect(first).toMatchObject({ code: "config_error", fields: ["batch.settleMs"] });
    expect(await wrong.ready().catch((error: unknown) => error)).toBe(first);
  });
});
