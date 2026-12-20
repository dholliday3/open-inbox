// A drain in its own process, for engine.test.ts to kill mid-delivery: node --conditions=open-inbox-source <this> <url> <schema> <route>
import { registerHooks } from "node:module";

// The sources import each other as `.js`; Node strips types but doesn't map those to the `.ts` files.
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

const [url, schema, routeKey] = process.argv.slice(2) as [string, string, string];
const { default: pg } = await import("pg");
const { callbackRuntime, openInbox } = await import("@dholliday3/open-inbox-core");
const { postgres } = await import("../src/index.js");
const { testPack } = await import("../../../testing/conformance/src/helpers.js");

const inbox = openInbox({
  storage: postgres(new pg.Pool({ connectionString: url, max: 2 }), { schema, lockLeaseMs: 500 }),
  sources: [testPack()],
  production: true,
  autoDrain: false,
  defaultAction: "deliver",
  runtime: callbackRuntime(async ({ batch }) => {
    process.stdout.write(`delivering ${batch.id}\n`);
    await new Promise(() => {});
  }),
});
await inbox.drain({ routeKey });
