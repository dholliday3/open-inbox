import { parseArgs } from "node:util";
import {
  DEFAULT_TENANT,
  type EventStatus,
  FINAL_STATUSES,
  type InboxEvent,
  inspectLedger,
  OpenInboxError,
  type StoredRule,
  storedRuleProblems,
} from "@dholliday3/open-inbox-core";
import { migrate as migrateSchema, postgres } from "@dholliday3/open-inbox-postgres";
import pg from "pg";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = `usage: open-inbox <command>

  migrate   create or upgrade the Postgres tables
  inspect   print events as JSON: what arrived, what was decided and why, and the batches they went in
            [--tenant default] [--route <key>] [--source <name>] [--status pending,dead]
            [--event <id>]... [--limit 100] [--payload]
  replay    run rules and delivery again for events that finished (delivered, dropped, kept, dead...)
            [--tenant default] --event <id> [--event <id>]...
  rules     the rules kept in Postgres, which run after the rules in code; a change applies to events
            classified from then on, with no deploy
              rules list   [--tenant default]
              rules set    [--tenant default] '<rule as JSON>'   adds it, or replaces the rule with its name
              rules remove [--tenant default] --name <name>

Every command takes [--schema open_inbox] and connects with --url or DATABASE_URL.`;

const STATUSES: Record<EventStatus, true> = {
  received: true,
  classifying: true,
  dropped: true,
  kept: true,
  ignored: true,
  stale: true,
  pending: true,
  delivering: true,
  delivered: true,
  failed: true,
  dead: true,
};

class UsageError extends Error {}

/** Runs a CLI command and returns the exit code. */
export async function main(
  argv: string[],
  io: Io = { out: console.log, err: console.error },
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  if (rest.includes("--help") || rest.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  try {
    switch (command) {
      case "migrate":
        return await migrate(rest, io, env);
      case "inspect":
        return await inspect(rest, io, env);
      case "replay":
        return await replay(rest, io, env);
      case "rules":
        return await rules(rest, io, env);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return command === undefined ? 2 : 0;
      default:
        io.err(`Unknown command "${command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    if ((error as { code?: unknown }).code === "42P01") {
      io.err(
        "No open-inbox tables in that schema. Run `open-inbox migrate` with the same --schema, or check --schema.",
      );
      return 1;
    }
    if (error instanceof OpenInboxError) {
      io.err(error.message);
      return 1;
    }
    io.err(`open-inbox ${command} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const common = {
  url: { type: "string" },
  schema: { type: "string" },
} as const;

function usage<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

async function withPool<T>(
  values: { url?: string | undefined },
  env: Record<string, string | undefined>,
  run: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  const connectionString = values.url ?? env.DATABASE_URL;
  if (!connectionString) throw new UsageError("Pass --url or set DATABASE_URL to the Postgres database.");
  const pool = new pg.Pool({ connectionString, max: 2 });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

async function migrate(args: string[], io: Io, env: Record<string, string | undefined>): Promise<number> {
  const { values } = usage(() => parseArgs({ args, options: common }));
  const schema = values.schema ?? "open_inbox";
  const applied = await withPool(values, env, (pool) => migrateSchema(pool, { schema }));
  io.out(
    applied.length === 0
      ? `Schema ${schema} is up to date.`
      : `Applied migration${applied.length === 1 ? "" : "s"} ${applied.join(", ")} to schema ${schema}.`,
  );
  return 0;
}

async function inspect(args: string[], io: Io, env: Record<string, string | undefined>): Promise<number> {
  const { values } = usage(() =>
    parseArgs({
      args,
      options: {
        ...common,
        tenant: { type: "string" },
        route: { type: "string" },
        source: { type: "string" },
        status: { type: "string" },
        event: { type: "string", multiple: true },
        limit: { type: "string" },
        payload: { type: "boolean" },
      },
    }),
  );
  const status = values.status?.split(",").map((s) => {
    if (!Object.hasOwn(STATUSES, s)) {
      throw new UsageError(`Unknown status "${s}". Use one of: ${Object.keys(STATUSES).join(", ")}.`);
    }
    return s as EventStatus;
  });
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new UsageError("--limit must be a whole number of 1 or more.");
  }
  const found = await withPool(values, env, (pool) =>
    inspectLedger(postgres(pool, schemaOption(values.schema)), values.tenant ?? DEFAULT_TENANT, {
      ...(values.route !== undefined ? { routeKey: values.route } : {}),
      ...(values.source !== undefined ? { source: values.source } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(values.event !== undefined ? { eventIds: values.event } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  );
  const events = values.payload ? found.events : found.events.map(withoutPayload);
  io.out(JSON.stringify({ ...found, events }, null, 2));
  return 0;
}

async function replay(args: string[], io: Io, env: Record<string, string | undefined>): Promise<number> {
  const { values } = usage(() =>
    parseArgs({
      args,
      options: { ...common, tenant: { type: "string" }, event: { type: "string", multiple: true } },
    }),
  );
  const ids = [...new Set(values.event ?? [])];
  if (ids.length === 0) throw new UsageError("Name the events to replay with --event <id>.");
  const tenant = values.tenant ?? DEFAULT_TENANT;
  const { count, before } = await withPool(values, env, async (pool) => {
    const storage = postgres(pool, schemaOption(values.schema));
    const before = await storage.listEvents({ tenant, eventIds: ids, limit: ids.length });
    return { count: await storage.resetEvents(tenant, ids), before };
  });
  io.out(
    `Replayed ${count} of ${ids.length} event${ids.length === 1 ? "" : "s"}. The next sweep runs rules and delivery for them again.`,
  );
  const status = new Map(before.map((e) => [e.id, e.status]));
  for (const id of ids) {
    const was = status.get(id);
    if (was === undefined) io.err(`${id}: not found in tenant ${tenant}.`);
    else if (!FINAL_STATUSES.includes(was))
      io.err(`${id}: still ${was}, so it wasn't replayed; it finishes on its own.`);
  }
  return count === ids.length ? 0 : 1;
}

async function rules(args: string[], io: Io, env: Record<string, string | undefined>): Promise<number> {
  const [action, ...rest] = args;
  const { values, positionals } = usage(() =>
    parseArgs({
      args: rest,
      allowPositionals: action === "set",
      options: { ...common, tenant: { type: "string" }, name: { type: "string" } },
    }),
  );
  const tenant = values.tenant ?? DEFAULT_TENANT;
  const storage = (pool: pg.Pool) => postgres(pool, schemaOption(values.schema));
  switch (action) {
    case "list": {
      const found = await withPool(values, env, (pool) => storage(pool).listRules(tenant));
      io.out(JSON.stringify(found, null, 2));
      return 0;
    }
    case "set": {
      if (positionals.length !== 1) throw new UsageError("Pass one rule as JSON, in quotes.");
      let rule: unknown;
      try {
        rule = JSON.parse(positionals[0] as string);
      } catch {
        throw new UsageError("The rule isn't valid JSON.");
      }
      const problems = storedRuleProblems(rule);
      if (problems.length > 0) {
        throw new UsageError(
          `The rule is invalid: ${problems.join(", ")}. It needs a name, a match object, then (deliver, keep or drop) and a whole-number position.`,
        );
      }
      await withPool(values, env, (pool) => storage(pool).putRule(tenant, rule as StoredRule));
      io.out(
        `Saved rule ${(rule as StoredRule).name} for tenant ${tenant}. It applies to events classified from now on.`,
      );
      return 0;
    }
    case "remove": {
      if (!values.name) throw new UsageError("Name the rule to remove with --name <name>.");
      const name = values.name;
      const removed = await withPool(values, env, (pool) => storage(pool).deleteRule(tenant, name));
      if (!removed) {
        io.err(`No stored rule named ${name} in tenant ${tenant}.`);
        return 1;
      }
      io.out(`Removed rule ${name} from tenant ${tenant}.`);
      return 0;
    }
    default:
      throw new UsageError("Use rules list, rules set or rules remove.");
  }
}

function schemaOption(schema: string | undefined): { schema?: string } {
  return schema === undefined ? {} : { schema };
}

function withoutPayload(event: InboxEvent): Omit<InboxEvent, "payload"> {
  const { payload: _payload, ...rest } = event;
  return rest;
}
