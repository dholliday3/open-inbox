# @dholliday3/open-inbox-eve

[open-inbox](https://github.com/dholliday3/open-inbox) for [eve](https://www.npmjs.com/package/eve) agents: one mount file gives an agent an inbox for webhooks and email, and an outbox for what it sends. It works on self-hosted eve and on eve hosted on Vercel, with eve 1.0.0 or later.

```sh
pnpm add @dholliday3/open-inbox-eve
```

```ts
// agent/extensions/inbox.ts
import inbox from "@dholliday3/open-inbox-eve";
import { slackDispatcher } from "@dholliday3/open-inbox-eve/outbox";
import slack from "../channels/slack";

export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  sources: {
    linear: { secret: process.env.LINEAR_WEBHOOK_SECRET },
    github: { secret: process.env.GITHUB_WEBHOOK_SECRET },
  },
  destination: () => ({ channel: slack, target: { channelId: "C0INBOX" } }),
  rules: [{ name: "new-tickets", match: { type: "linear.issue.created" }, then: "deliver" }],
  defaultAction: "keep", // everything else is recorded without a turn
  outbox: { destinations: { slack: slackDispatcher({ token: process.env.SLACK_BOT_TOKEN }) } },
});
```

That serves `POST /eve/v1/inbox/<source>`, sweeps every minute, creates its tables on the first request, and gives the agent an `inbox__send` tool. `eve build` needs no secrets; a source whose secret isn't set is left out.

- [Setup, permissions, webhooks and checks](https://github.com/dholliday3/open-inbox/blob/main/docs/eve.md)
- [Start the agent from new Linear tickets](https://github.com/dholliday3/open-inbox/blob/main/docs/eve.md#6-start-the-agent-from-new-tickets)
- [Send Slack messages through your own code](https://github.com/dholliday3/open-inbox/blob/main/docs/eve.md#send-through-your-own-code)
- [Every option](https://github.com/dholliday3/open-inbox/blob/main/docs/configuration.md)

It needs Node 24 or later. Its tests use fake providers that sign like the real ones; it hasn't yet run against real webhooks in production. MIT.
