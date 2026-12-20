import type { Outbox } from "@dholliday3/open-inbox/outbox";
import { defineDynamic } from "eve/tools";
import extension from "../extension.js";
import type { InboxExtensionConfig } from "../lib/config.js";
import { ready } from "../lib/inbox.js";
import { outboxSendTool } from "../lib/runtime.js";

async function outbox(): Promise<Outbox> {
  const { outbox } = await ready();
  if (!outbox) throw new Error("open-inbox has no outbox configured.");
  return outbox;
}

const lazy: Pick<Outbox, "send" | "dispatch" | "inspect"> = {
  send: async (input) => (await outbox()).send(input),
  dispatch: async (input) => (await outbox()).dispatch(input),
  inspect: async (input) => (await outbox()).inspect(input),
};

let tool: ReturnType<typeof outboxSendTool> | undefined;

let failed = false;

// Offered only when the mount configures an outbox. Mounted as inbox.ts, it's `inbox__send`. This runs before
// every model call in every session, so a bad outbox config drops the tool rather than failing the turn.
export default defineDynamic(() => {
  const config = (extension.config as InboxExtensionConfig).outbox;
  if (!config || failed) return null;
  try {
    tool ??= outboxSendTool(lazy, {
      destinations: config.toolDestinations ?? Object.keys(config.destinations),
      ...(config.allowUrgent ? { allowUrgent: true } : {}),
      ...(config.tenant ? { tenant: config.tenant } : {}),
    });
  } catch (error) {
    failed = true;
    console.error(
      `open-inbox: the send tool is off: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  return { send: tool };
});
