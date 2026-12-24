// Drives the built harness agent the way a deploy runs it (node .output/server/index.mjs), with fakes for
// every outside service and a scripted model. Run from the app directory after `eve build`.
// Env: DATABASE_URL (what the app and the libraries use: direct or pooled), DIRECT_DATABASE_URL,
// OPEN_CONNECT_DIR (an open-connect checkout, for its fake provider).
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import pg from "pg";
import { expect } from "./expect.mjs";
import { startFakes } from "./fakes.mjs";

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};
const DATABASE_URL = need("DATABASE_URL");
const DIRECT = need("DIRECT_DATABASE_URL");
const TOKEN = randomBytes(16).toString("hex");
const LINEAR_SECRET = "lin_wh_harness";
const PORT = 4610;
const base = `http://127.0.0.1:${PORT}`;
// Everything the agent reads, unset for the server unless a step sets it.
const ENV = [
  "DATABASE_URL",
  "DIRECT_DATABASE_URL",
  "SHADOW_DATABASE_URL",
  "LINEAR_WEBHOOK_SECRET",
  "SLACK_BOT_TOKEN",
  "SLACK_TEAM_ID",
  "SLACK_API_URL",
  "QUARRY_URL",
  "QUARRY_SERVICE_TOKEN",
  "QUARRY_MEMORY_TOKEN",
  "QUARRY_MEMORY_SOURCE_ID",
  "OPEN_CONNECT_KEY",
  "AGENT_URL",
  "TRACKER_URL",
  "TRACKER_SPEC_URL",
  "TRACKER_CLIENT_ID",
  "TRACKER_CLIENT_SECRET",
  "HARNESS_TOKEN",
  "WORKFLOW_LOCAL_BASE_URL",
  "VERCEL_URL",
  "VERCEL_ENV",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, read, { timeoutMs = 10_000, everyMs = 200 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`${what}: not seen within ${timeoutMs} ms (last: ${JSON.stringify(last)})`);
}

async function serve(env, nodeArgs = []) {
  const clean = { ...process.env };
  for (const key of ENV) delete clean[key];
  const child = spawn(process.execPath, [...nodeArgs, ".output/server/index.mjs"], {
    env: { ...clean, PORT: String(PORT), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => (log += c));
  child.stderr.on("data", (c) => (log += c));
  for (let i = 0; i < 200 && !log.includes("Listening"); i++) await sleep(100);
  if (!log.includes("Listening")) throw new Error(`the server didn't start:\n${log}`);
  return {
    log: () => log,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise((r) => child.once("exit", r));
    },
  };
}

const userHeaders = (user) => ({
  authorization: `Bearer ${TOKEN}`,
  "x-harness-user": user,
  "content-type": "application/json",
});

/** Starts a session as `user` and reads its stream until `until(fact)` returns something. */
async function session(user, message, until) {
  const started = await fetch(`${base}/eve/v1/session`, {
    method: "POST",
    headers: userHeaders(user),
    body: JSON.stringify({ message }),
  });
  if (started.status !== 202) throw new Error(`session answered ${started.status}: ${await started.text()}`);
  const { sessionId } = await started.json();
  return { sessionId, ...(await follow(sessionId, user, until)) };
}

async function follow(sessionId, user, until) {
  const stream = await fetch(`${base}/eve/v1/session/${sessionId}/stream`, { headers: userHeaders(user) });
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  const texts = [];
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the stream ended before the turn settled: ${texts.join("\n")}`);
    buffer += decoder.decode(value, { stream: true });
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      for (const fact of JSON.parse(line).facts ?? []) {
        if (process.env.HARNESS_DEBUG) console.log(JSON.stringify(fact).slice(0, 400));
        if (fact.type === "content.completed" && fact.data.kind === "text") texts.push(fact.data.value);
        const result = until(fact, texts);
        if (result !== undefined) {
          await reader.cancel();
          return { result, text: texts.join("\n") };
        }
      }
    }
  }
}

const settled = (fact) => {
  if (fact.type !== "turn.settled") return undefined;
  if (fact.data.outcome !== "completed") throw new Error(`turn ${fact.data.outcome}`);
  return true;
};

/** One turn in a new session; resolves with the agent's reply text. */
async function turn(user, message) {
  return (await session(user, message, settled)).text;
}

function webhook(body) {
  return fetch(`${base}/eve/v1/inbox/linear`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "linear-signature": createHmac("sha256", LINEAR_SECRET).update(body).digest("hex"),
      "linear-delivery": randomBytes(4).toString("hex"),
      "linear-event": "Issue",
    },
  });
}

function linearIssue(n) {
  const now = new Date().toISOString();
  return JSON.stringify({
    action: "create",
    type: "Issue",
    webhookTimestamp: Date.now(),
    webhookId: `w-${n}`,
    createdAt: now,
    actor: { id: "u-1", type: "user", name: "Dana" },
    data: {
      id: `issue-${n}`,
      identifier: `LIN-${n}`,
      title: "Checkout fails",
      createdAt: now,
      updatedAt: now,
    },
  });
}

async function run() {
  const db = new pg.Pool({ connectionString: DIRECT, max: 1 });
  const count = async (sql, params) => (await db.query(sql, params)).rows[0].n;
  const cardToBen = (c) => c.method === "chat.postMessage" && c.params.channel === "U0BEN" && !c.failed;

  // 1. No env vars: the agent serves, and each library is off rather than failing.
  const bare = await serve({});
  try {
    expect("no env vars: the agent serves", (await fetch(`${base}/eve/v1/health`)).status, 200);
    expect(
      "no env vars: the inbox route is off",
      (await fetch(`${base}/eve/v1/inbox/linear`, { method: "POST", body: "{}" })).status,
      404,
    );
    expect(
      "no env vars: the connect route is unavailable",
      (await fetch(`${base}/eve/v1/open-connect/tracker`)).status,
      503,
    );
  } catch (error) {
    console.error(bare.log());
    throw error;
  } finally {
    await bare.stop();
  }

  // 2. Everything set.
  const fakes = await startFakes({ openConnectDir: need("OPEN_CONNECT_DIR") });
  const env = {
    DATABASE_URL,
    HARNESS_TOKEN: TOKEN,
    LINEAR_WEBHOOK_SECRET: LINEAR_SECRET,
    SLACK_BOT_TOKEN: "xoxb-harness",
    SLACK_TEAM_ID: "T0ACME",
    SLACK_API_URL: `${fakes.base}/slack`,
    QUARRY_URL: fakes.base,
    QUARRY_SERVICE_TOKEN: "quarry-service",
    QUARRY_MEMORY_TOKEN: "quarry-connector",
    QUARRY_MEMORY_SOURCE_ID: "src-memory",
    OPEN_CONNECT_KEY: randomBytes(32).toString("base64"),
    AGENT_URL: base,
    WORKFLOW_LOCAL_BASE_URL: base,
    TRACKER_URL: fakes.provider.url,
    TRACKER_SPEC_URL: `${fakes.base}/tracker/openapi.json`,
    TRACKER_CLIENT_ID: fakes.clientId,
    TRACKER_CLIENT_SECRET: fakes.clientSecret,
  };
  // eve's own switch keeps this server's schedules off, so only step 3 fires them.
  const live = await serve({ ...env, EVE_SCHEDULES_DISABLED: "1" });
  try {
    // open-inbox: a signed webhook becomes a turn, and the turn writes through the app's ORM.
    expect(
      "inbox: a forged webhook",
      (
        await fetch(`${base}/eve/v1/inbox/linear`, {
          method: "POST",
          body: "{}",
          headers: { "linear-signature": "00" },
        })
      ).status,
      401,
    );
    expect("inbox: a signed webhook", (await webhook(linearIssue(1))).status, 200);
    await waitFor("inbox: the event is delivered", async () => {
      const { rows } = await db.query("select id, status from open_inbox.events").catch(() => ({ rows: [] }));
      return rows[0]?.status === "delivered" ? rows[0] : undefined;
    });
    await waitFor("inbox: the turn wrote the app's row through the ORM", () =>
      count("select count(*)::int as n from public.turn_records where kind = 'inbox'").then((n) => n === 1),
    );
    console.log("ok: inbox: the turn wrote the app's row through the ORM");

    // open-memory: a write and a read.
    const saved = await turn(
      "U0ANA",
      "save: Refund window | Refunds are accepted within 30 days. | https://docs.acme.example/refunds",
    );
    expect("memory: the write tool answers", saved, /"written":true/);
    const noteId = /"id":"([^"]+)"/.exec(saved)?.[1];
    expect(
      "memory: the note is in Postgres",
      await count("select count(*)::int as n from open_memory.notes where id = $1", [noteId]),
      1,
    );
    expect("memory: pushed to Quarry", fakes.pushed.has(noteId), true);
    expect(
      "memory: Ana recalls her note",
      await turn("U0ANA", "recall: what about refunds?"),
      /Refund window/,
    );
    expect(
      "memory: Ben doesn't see Ana's personal note",
      await turn("U0BEN", "recall: what about refunds?"),
      /^(?!.*Refund window)/s,
    );
    // Slack is down while Ana proposes, so the card is left for the cards schedule (step 3).
    fakes.slack.down = true;
    expect(
      "memory: the propose tool answers",
      await turn("U0ANA", `propose: ${noteId}`),
      /"scope":"company"/,
    );
    fakes.slack.down = false;
    expect("memory: Ben's card didn't reach him while Slack was down", fakes.calls.some(cardToBen), false);

    // open-connect: the first call asks Ana to connect; she does, through the fake provider; the tool runs.
    const asked = await session("U0ANA", "tracker: me", (fact, texts) => {
      if (fact.type === "turn.settled")
        throw new Error(
          `the turn settled before asking to connect: ${fact.data.outcome}, ${fact.data.error?.message ?? texts.join("\n")}`,
        );
      return fact.data?.request?.kind === "sign-in" ? fact.data.request.link?.url : undefined;
    });
    expect(
      "connect: the turn asks Ana to sign in, with an open-connect link",
      asked.result,
      new RegExp(`^${base}/eve/v1/open-connect/tracker\\?session=`),
    );
    const page = await (await fetch(asked.result)).text();
    const connectSession = /name="session" value="([^"]+)"/.exec(page)?.[1];
    const forward = await fetch(`${base}/eve/v1/open-connect/tracker`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ session: connectSession }),
    });
    const authorize = /content="0;url=([^"]+)"/.exec(await forward.text())[1].replaceAll("&#38;", "&");
    expect(
      "connect: Continue goes to the provider",
      authorize.startsWith(`${fakes.provider.url}/authorize`),
      true,
    );
    const callback = await fakes.provider.approve(authorize);
    const cookie = forward.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    let next = await fetch(callback, { headers: { cookie }, redirect: "manual" });
    for (let hops = 0; next.status >= 300 && next.status < 400 && hops < 5; hops++) {
      next = await fetch(new URL(next.headers.get("location"), base), { redirect: "manual" });
    }
    expect("connect: the callback lands", next.status, 200);
    const { text } = await follow(asked.sessionId, "U0ANA", settled);
    expect("connect: the tool ran with Ana's token", text, /fake-user/);
    expect(
      "connect: the credential is stored",
      await count("select count(*)::int as n from open_connect.credentials"),
      1,
    );
  } catch (error) {
    console.error(live.log());
    throw error;
  } finally {
    await live.stop();
  }

  // 3. The schedules. A built server has no route that fires a schedule, so this run moves the server's clock to
  // just before 06:00 UTC, the one minute every schedule here fires in, and lets its own cron runner fire them.
  const next6 = new Date();
  next6.setUTCHours(6, 0, 0, 0);
  if (next6.getTime() <= Date.now()) next6.setUTCDate(next6.getUTCDate() + 1);
  const events = (await db.query("select id from open_inbox.events")).rows.map((r) => r.id);
  execFileSync("pnpm", ["exec", "open-inbox", "replay", ...events.flatMap((id) => ["--event", id])], {
    env: { ...process.env, DATABASE_URL: DIRECT },
    stdio: "ignore",
  });
  const before = fakes.calls.length;
  const since = (what) => fakes.calls.slice(before).some((c) => `${c.service} ${c.method}`.startsWith(what));
  const clocked = await serve(
    { ...env, TZ: "UTC", HARNESS_CLOCK: new Date(next6.getTime() - 5_000).toISOString() },
    ["--import", "./clock.mjs"],
  );
  try {
    const fired = { timeoutMs: 30_000, everyMs: 500 };
    await waitFor(
      "memory__push: the notes are sent to Quarry",
      () => since("quarry POST /v1/sources/src-memory/documents"),
      fired,
    );
    console.log("ok: schedule memory__push ran");
    await waitFor(
      "memory__changes: Quarry's change feed is read",
      () => since("quarry GET /v1/changes"),
      fired,
    );
    console.log("ok: schedule memory__changes ran");
    await waitFor("memory__lint: the note's source is checked", () => since("quarry POST /v1/lookup"), fired);
    console.log("ok: schedule memory__lint ran");
    await waitFor(
      "memory__cards: the card Slack missed reaches Ben",
      () => fakes.calls.some(cardToBen),
      fired,
    );
    console.log("ok: schedule memory__cards ran");
    await waitFor(
      "inbox sweep: the replayed event is delivered again",
      () =>
        count("select count(*)::int as n from public.turn_records where kind = 'inbox'").then((n) => n === 2),
      fired,
    );
    console.log("ok: schedule inbox__sweep ran");
  } catch (error) {
    console.error(clocked.log());
    console.error(JSON.stringify(fakes.calls.slice(before).map((c) => `${c.service} ${c.method}`)));
    throw error;
  } finally {
    await clocked.stop();
  }
  return { db, fakes, env };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const { db, fakes } = await run();
  await db.end();
  await fakes.close();
}
