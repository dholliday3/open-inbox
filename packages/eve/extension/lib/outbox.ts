// The outbox's dispatchers, storages and the types for your own sender, so an agent installs only
// @dholliday3/open-inbox-eve, and the mount's own outbox.
export {
  type Dispatcher,
  type DispatchInput,
  type DispatchResult,
  memoryOutboxStorage,
  PermanentDispatchError,
  resendDispatcher,
  slackDispatcher,
  webhookDispatcher,
} from "@dholliday3/open-inbox/outbox";
export { mountedOutbox } from "./inbox.js";
