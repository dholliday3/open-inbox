import { outboxSendTool } from "@open-inbox/eve";
import { outbox } from "../lib/inbox.ts";

export default outboxSendTool(outbox, { destinations: ["lab"] });
