// The outbox's dispatchers and storages, so an agent installs only @dholliday3/open-inbox-eve, and its own outbox.
export {
  memoryOutboxStorage,
  resendDispatcher,
  slackDispatcher,
  webhookDispatcher,
} from "@dholliday3/open-inbox/outbox";
export { mountedOutbox } from "./inbox.js";
