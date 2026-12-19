// The outbox's dispatchers and storages, so an agent installs only @open-inbox/eve.
export {
  memoryOutboxStorage,
  resendDispatcher,
  slackDispatcher,
  webhookDispatcher,
} from "@open-inbox/outbox";
