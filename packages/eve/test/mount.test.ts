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
});
