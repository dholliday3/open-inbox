// Checks the built agent the way a deploy would run it: node .output/server/index.mjs.
// 1. No webhook secret: the inbox route answers 404. 2. With them: a forged webhook gets 401, a signed one 200,
// the tables are created on first use, and the event is delivered from inside the request.
// Needs OPEN_INBOX_TEST_DATABASE_URL (a pooler URL works).
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import pg from "pg";

const url = process.env.OPEN_INBOX_TEST_DATABASE_URL;
if (!url) throw new Error("Set OPEN_INBOX_TEST_DATABASE_URL.");
const schema = `oi_minimal_${randomBytes(4).toString("hex")}`;
const secret = "lin_wh_check_secret";

async function serve(port, env) {
  const clean = { ...process.env };
  for (const key of ["DATABASE_URL", "LINEAR_WEBHOOK_SECRET", "INBOX_SCHEMA", "SLACK_BOT_TOKEN"])
    delete clean[key];
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    env: { ...clean, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => (log += c));
  child.stderr.on("data", (c) => (log += c));
  for (let i = 0; i < 100 && !log.includes("Listening"); i++) await new Promise((r) => setTimeout(r, 100));
  return { child, log: () => log };
}

const post = (port, body, headers) =>
  fetch(`http://127.0.0.1:${port}/eve/v1/inbox/linear`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });

function expect(what, actual, wanted) {
  if (actual !== wanted) throw new Error(`${what}: expected ${wanted}, got ${actual}`);
  console.log(`ok: ${what}`);
}

const bare = await serve(4391, { DATABASE_URL: url, INBOX_SCHEMA: schema });
try {
  expect("no secret, route answers", (await post(4391, "{}", {})).status, 404);
} finally {
  bare.child.kill();
}

const live = await serve(4392, { DATABASE_URL: url, LINEAR_WEBHOOK_SECRET: secret, INBOX_SCHEMA: schema });
const db = new pg.Pool({ connectionString: url, max: 1 });
try {
  expect("forged webhook", (await post(4392, "{}", { "linear-signature": "00" })).status, 401);
  const now = new Date().toISOString();
  const body = JSON.stringify({
    action: "create",
    type: "Issue",
    webhookTimestamp: Date.now(),
    webhookId: "w-1",
    createdAt: now,
    actor: { id: "u-1", type: "user", name: "Dana" },
    data: { id: "issue-1", identifier: "LIN-1", title: "Checkout fails", createdAt: now, updatedAt: now },
  });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const accepted = await post(4392, body, {
    "linear-signature": signature,
    "linear-delivery": "d-1",
    "linear-event": "Issue",
  });
  expect("signed webhook", accepted.status, 200);
  let status;
  for (let i = 0; i < 50 && status !== "delivered"; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const { rows } = await db
      .query(
        `select e.status, b.error from "${schema}".events e left join "${schema}".batches b on b.id = e.batch_id`,
      )
      .catch(() => ({ rows: [] }));
    status = rows[0]?.status;
    if (status === "failed") console.error(rows[0]?.error);
  }
  expect("event delivered", status, "delivered");
} catch (error) {
  console.error(live.log());
  throw error;
} finally {
  live.child.kill();
  await db.query(`drop schema if exists "${schema}" cascade`).catch(() => {});
  await db.end();
}
