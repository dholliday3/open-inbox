// The outbox's dispatchers and storages, so an agent installs only @dholliday3/open-inbox-eve.
export {
  memoryOutboxStorage,
  resendDispatcher,
  slackDispatcher,
  webhookDispatcher,
} from "@dholliday3/open-inbox/outbox";
