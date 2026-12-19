import type { Outbox } from "@open-inbox/outbox";
import { defineDynamic } from "eve/tools";
import extension from "../extension.js";
import type { InboxExtensionConfig } from "../lib/config.js";
import { ready } from "../lib/inbox.js";
import { outboxSendTool } from "../lib/runtime.js";

async function outbox(): Promise<Outbox> {
  const built = await ready();
  if (!built?.outbox) throw new Error("open-inbox has no outbox configured.");
  return built.outbox;
}

const lazy: Pick<Outbox, "send" | "dispatch" | "inspect"> = {
  send: async (input) => (await outbox()).send(input),
  dispatch: async (input) => (await outbox()).dispatch(input),
  inspect: async (input) => (await outbox()).inspect(input),
};

let tool: ReturnType<typeof outboxSendTool> | undefined;

// Offered only when the mount configures an outbox. Mounted as inbox.ts, it's `inbox__send`.
export default defineDynamic(() => {
  const config = (extension.config as InboxExtensionConfig).outbox;
  if (!config) return null;
  tool ??= outboxSendTool(lazy, {
    destinations: config.toolDestinations ?? Object.keys(config.destinations),
    ...(config.allowUrgent ? { allowUrgent: true } : {}),
  });
  return { send: tool };
});
