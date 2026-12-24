// Runs the built agent as a deploy would and sends it signed Linear webhooks. It checks which ones start the agent,
// what arrives as one turn, and that the agent's Slack message goes out through the app's own sender.
// Needs OPEN_INBOX_TEST_DATABASE_URL (a pooler URL works).
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

const url = process.env.OPEN_INBOX_TEST_DATABASE_URL;
if (!url) throw new Error("Set OPEN_INBOX_TEST_DATABASE_URL.");
const schema = `oi_tickets_${randomBytes(4).toString("hex")}`;
const secret = "lin_wh_check_secret";
// eve keeps sessions between runs, so each run has tickets of its own.
const run = Date.now() % 1_000_000_000;
const NEW = `ENG-${run}1`;
const LATE = `ENG-${run}2`;
const OWN = `ENG-${run}3`;
const OTHER_TEAM = `OPS-${run}1`;
const PORT = 4393;

function expect(what, actual, wanted) {
  if (!isDeepStrictEqual(actual, wanted))
    throw new Error(`${what}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
  console.log(`ok: ${what}`);
}

async function until(read, done) {
  let value = await read();
  for (let i = 0; i < 100 && !done(value); i++) {
    await new Promise((r) => setTimeout(r, 200));
    value = await read();
  }
  return value;
}

const posts = [];
const slack = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  posts.push(JSON.parse(body));
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ ok: true, ts: `1.${posts.length}` }));
});
await new Promise((r) => slack.listen(0, "127.0.0.1", r));

const child = spawn(process.execPath, [".output/server/index.mjs"], {
  env: {
    ...process.env,
    PORT: String(PORT),
    DATABASE_URL: url,
    INBOX_SCHEMA: schema,
    LINEAR_WEBHOOK_SECRET: secret,
    SLACK_BOT_TOKEN: "xoxb-check",
    SLACK_API_URL: `http://127.0.0.1:${slack.address().port}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (c) => (log += c));
child.stderr.on("data", (c) => (log += c));

const start = Date.now();
const at = (seconds) => new Date(start + seconds * 1000).toISOString();
const DANA = { id: "u-1", type: "user", name: "Dana" };

async function send(type, action, data, { actor = DANA, sentAt = Date.now() } = {}) {
  const body = JSON.stringify({
    type,
    action,
    actor,
    data,
    createdAt: data.updatedAt,
    webhookId: "w-1",
    webhookTimestamp: sentAt,
    ...(action === "update" ? { updatedFrom: { title: "Old" } } : {}),
  });
  const response = await fetch(`http://127.0.0.1:${PORT}/eve/v1/inbox/linear`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "linear-event": type,
      "linear-delivery": randomUUID(),
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
  });
  if (response.status !== 200) throw new Error(`${type} ${action}: ${response.status}`);
}
const ticket = (identifier, updatedAt = at(0), team = "ENG") => ({
  id: `id-${identifier}`,
  identifier,
  title: "Checkout fails",
  team: { id: `t-${team}`, key: team, name: team },
  createdAt: at(0),
  updatedAt,
});
const comment = (identifier, body, updatedAt) => ({
  id: randomUUID(),
  issueId: `id-${identifier}`,
  body,
  createdAt: updatedAt,
  updatedAt,
});

const db = new pg.Pool({ connectionString: url, max: 1 });
const events = async (identifier) => {
  const { rows } = await db.query(
    `select type, status, rule, batch_id, duplicates from "${schema}".events where subject = $1 order by received_at`,
    [`linear:issue:id-${identifier}`],
  );
  return rows;
};
const decided = (rows) =>
  rows.every((r) => !["received", "classifying", "pending", "delivering"].includes(r.status));
const short = (rows) => rows.map((r) => `${r.type} ${r.status} ${r.rule}`);

try {
  for (let i = 0; i < 100 && !log.includes("Listening"); i++) await new Promise((r) => setTimeout(r, 100));

  // A new ticket, resent by Linear, and a comment for the agent a moment later: one turn.
  await send("Issue", "create", ticket(NEW));
  await send("Issue", "create", ticket(NEW));
  await send("Comment", "create", comment(NEW, "@agent any idea?", at(1)));
  const first = await until(
    () => events(NEW),
    (rows) => rows.length === 2 && decided(rows),
  );
  expect("a new ticket and a mention are delivered", short(first), [
    "linear.issue.created delivered new-tickets",
    "linear.comment.created delivered mentions",
  ]);
  expect("as one turn", new Set(first.map((r) => r.batch_id)).size, 1);
  expect("and the resend is counted, not delivered", first[0].duplicates, 1);

  // Linear retries a failed webhook for hours, so a ticket's own webhook can arrive after its first update. Its docs
  // don't say whether a retry's timestamp is new, so this one is as old as its last retry could be.
  await send("Issue", "update", ticket(LATE, at(5)));
  await until(
    () => events(LATE),
    (rows) => rows.length === 1 && decided(rows),
  );
  await send("Issue", "create", ticket(LATE), { sentAt: Date.now() - 7.1 * 3_600_000 });
  expect(
    "a ticket that arrives after its first update still starts the agent",
    short(
      await until(
        () => events(LATE),
        (rows) => rows.length === 2 && decided(rows),
      ),
    ),
    ["linear.issue.updated kept null", "linear.issue.created delivered new-tickets"],
  );

  await send("Issue", "create", ticket(OTHER_TEAM, at(0), "OPS"));
  await send("Issue", "create", ticket(OWN), {
    actor: { id: "agent-linear-user-id", type: "user", name: "Agent" },
  });
  expect(
    "another team's ticket is recorded without a turn",
    short(
      await until(
        () => events(OTHER_TEAM),
        (rows) => rows.length === 1 && decided(rows),
      ),
    ),
    ["linear.issue.created kept null"],
  );
  expect(
    "the agent's own ticket is dropped",
    short(
      await until(
        () => events(OWN),
        (rows) => rows.length === 1 && decided(rows),
      ),
    ),
    ["linear.issue.created dropped ignore-self"],
  );

  await until(
    () => posts,
    (p) => p.length >= 2,
  );
  expect(
    "each turn posted once, through the app's own sender",
    posts.toSorted((a, b) => a.channel.localeCompare(b.channel)),
    [NEW, LATE].map((id) => ({ channel: `C0${id}`, text: `Looking at ${id}.\n_Sent by the agent_` })),
  );
  const { rows: sent } = await until(
    () => db.query(`select status, provider_message_id is not null as id from "${schema}".outbox`),
    ({ rows }) => rows.length === 2 && rows.every((r) => r.status === "sent"),
  );
  expect("and the outbox recorded both", sent, [
    { status: "sent", id: true },
    { status: "sent", id: true },
  ]);
} catch (error) {
  console.error(log);
  throw error;
} finally {
  child.kill();
  slack.close();
  await db.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
  await db.end();
}
