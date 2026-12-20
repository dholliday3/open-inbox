// An outbox dispatch in its own process, for outbox.test.ts to kill mid-send: node --conditions=open-inbox-source <this> <url> <schema> <leaseMs>
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
  },
});

const [url, schema, leaseMs] = process.argv.slice(2) as [string, string, string];
const { default: pg } = await import("pg");
const { openOutbox } = await import("@dholliday3/open-inbox-outbox");
const { postgresOutbox } = await import("../src/index.js");

const outbox = openOutbox({
  storage: postgresOutbox(new pg.Pool({ connectionString: url, max: 2 }), {
    schema,
    lockLeaseMs: Number(leaseMs),
  }),
  destinations: {
    email: {
      kind: "email",
      async send({ idempotencyKey }) {
        // The provider has accepted; the process dies before it hears back.
        process.stdout.write(`accepted ${idempotencyKey}\n`);
        return new Promise(() => {});
      },
    },
  },
  approve: async () => "yes",
});
await outbox.dispatch();
