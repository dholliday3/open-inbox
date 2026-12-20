#!/usr/bin/env node
import { cpus, totalmem } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULTS, type Triage } from "@dholliday3/open-inbox-core";
import pg from "pg";
import { exportCases } from "./export.js";
import { type LoadResult, runLoad } from "./load.js";
import { loadCases, runTriageEval } from "./triage.js";

const USAGE = `open-inbox-bench load --url <postgres url> [--rates 25,50,100] [--seconds 10] [--routes 50] [--runtime-ms 0] [--pool 10] [--settle-ms 2000] [--max-wait-ms 30000] [--max-events 50]
open-inbox-bench export --url <postgres url> --tenant <tenant> [--schema open_inbox] [--since 2026-12-01] [--limit 500] > cases.jsonl
open-inbox-bench triage --cases <file.jsonl> --triage <module exporting a Triage as default> [--split dev] [--timeout-ms 10000]`;

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "load") return load(rest);
  if (command === "triage") return triage(rest);
  if (command === "export") return exportLedger(rest);
  console.error(USAGE);
  process.exitCode = 2;
}

async function load(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      rates: { type: "string", default: "25,50,100,200,400,800" },
      seconds: { type: "string", default: "10" },
      routes: { type: "string", default: "50" },
      "runtime-ms": { type: "string", default: "0" },
      pool: { type: "string", default: "10" },
      "settle-ms": { type: "string", default: String(DEFAULTS.settleMs) },
      "max-wait-ms": { type: "string", default: String(DEFAULTS.maxWaitMs) },
      "max-events": { type: "string", default: String(DEFAULTS.maxEvents) },
    },
  });
  if (!values.url) throw new Error(`--url is required.\n${USAGE}`);
  const batch = {
    settleMs: positive("--settle-ms", values["settle-ms"]),
    maxWaitMs: positive("--max-wait-ms", values["max-wait-ms"]),
    maxEvents: positive("--max-events", values["max-events"]),
  };
  const rates = values.rates.split(",").map((r) => positive("--rates", r));
  const seconds = positive("--seconds", values.seconds);
  const routes = positive("--routes", values.routes);
  const runtimeMs = Number(values["runtime-ms"]);
  if (!Number.isFinite(runtimeMs) || runtimeMs < 0) throw new Error("--runtime-ms must be 0 or more.");
  const poolSize = positive("--pool", values.pool);
  const settleMs = batch.settleMs;
  const db = new pg.Pool({ connectionString: values.url, max: 1 });
  const version =
    (await db.query<{ v: string }>("select current_setting($$server_version$$) as v")).rows[0]?.v ?? "?";
  await db.end();
  const cpu = cpus();
  console.log(
    `Machine: ${cpu[0]?.model ?? "?"} × ${cpu.length}, ${Math.round(totalmem() / 2 ** 30)} GiB, Node ${process.version}, Postgres ${version}`,
  );
  console.log(
    `Batching: settle ${batch.settleMs} ms, max wait ${batch.maxWaitMs} ms, ${batch.maxEvents} events. Routes ${values.routes}, agent ${values["runtime-ms"]} ms, pool ${values.pool}.\n`,
  );
  console.log(
    "| rate/s | ingest/s | handle p50/p95 ms | delivered/s, whole run | lag p50/p95/max ms | events/batch p50/p95/max | lost | twice | early batches | row writes/1k | dead tuples/1k | autovacuums | WAL KiB/1k |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  let best: LoadResult | undefined;
  for (const rate of rates) {
    const r = await runLoad({
      connectionString: values.url,
      rate,
      seconds,
      routes,
      runtimeMs,
      poolSize,
      batch,
    });
    console.log(
      `| ${r.rate} | ${r.ingestPerSec} | ${r.handleMs.p50} / ${r.handleMs.p95} | ${r.drainPerSec} | ${r.lagMs.p50} / ${r.lagMs.p95} / ${r.lagMs.max} | ${r.eventsPerBatch.p50} / ${r.eventsPerBatch.p95} / ${r.eventsPerBatch.max} | ${r.lost} | ${r.deliveredTwice} | ${r.earlyBatches} | ${r.rowWritesPer1k} | ${r.deadTuplesPer1k} | ${r.autovacuums} | ${Math.round(r.walBytesPer1k / 1024)} |`,
    );
    const healthy =
      r.sent > 0 &&
      r.accepted === r.sent &&
      r.ingestPerSec >= rate * 0.95 &&
      r.lost === 0 &&
      r.deliveredTwice === 0 &&
      r.earlyBatches === 0 &&
      r.lagMs.p95 < settleMs;
    if (!healthy) break;
    best = r;
  }
  console.log(
    best
      ? `\nHighest rate accepted in full, with p95 lag under the ${settleMs} ms settle window and nothing lost, doubled or early: ${best.rate}/s (ingest ${best.ingestPerSec}/s, drain ${best.drainPerSec}/s).`
      : `\nNo rate kept p95 lag under the ${settleMs} ms settle window.`,
  );
}

async function triage(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      cases: { type: "string" },
      triage: { type: "string" },
      split: { type: "string", default: "dev" },
      "timeout-ms": { type: "string", default: String(DEFAULTS.triageTimeoutMs) },
    },
  });
  if (!values.cases || !values.triage) throw new Error(`--cases and --triage are required.\n${USAGE}`);
  if (values.split !== "dev" && values.split !== "test") throw new Error("--split must be dev or test.");
  const mod = (await import(pathToFileURL(values.triage).href)) as {
    default: Triage;
    spent?: () => number;
  };
  const report = await runTriageEval({
    cases: loadCases(values.cases),
    split: values.split,
    triage: mod.default,
    timeoutMs: positive("--timeout-ms", values["timeout-ms"]),
    ...(mod.spent ? { spent: mod.spent } : {}),
  });
  console.log(JSON.stringify(report, null, 2));
}

async function exportLedger(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: "string" },
      tenant: { type: "string" },
      schema: { type: "string" },
      since: { type: "string" },
      limit: { type: "string", default: "500" },
    },
  });
  if (!values.url || !values.tenant) throw new Error(`--url and --tenant are required.\n${USAGE}`);
  const cases = await exportCases({
    connectionString: values.url,
    tenant: values.tenant,
    limit: positive("--limit", values.limit),
    ...(values.schema ? { schema: values.schema } : {}),
    ...(values.since ? { since: new Date(values.since) } : {}),
  });
  for (const c of cases) process.stdout.write(`${JSON.stringify(c)}\n`);
  console.error(
    `Exported ${cases.length} triaged events. Fill label.worth (true or false) on each line, then run the triage eval.`,
  );
}

function positive(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} must be a number above 0, not "${value}".`);
  return n;
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
