import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fakeLinear } from "@dholliday3/open-inbox-fakes";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("the open-inbox package", () => {
  it("builds every subpath's dist file from a source file of the same name", () => {
    const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
    for (const [subpath, target] of Object.entries<Record<string, string>>(pkg.exports)) {
      const name = subpath === "." ? "index" : subpath.slice(2);
      expect(target).toEqual({
        "open-inbox-source": `./src/${name}.ts`,
        types: `./dist/${name}.d.ts`,
        default: `./dist/${name}.js`,
      });
      expect(existsSync(`${root}/src/${name}.ts`)).toBe(true);
    }
    expect(Object.keys(pkg.exports)).toEqual([".", "./pg", "./sources", "./outbox", "./eve"]);
    expect(pkg.bin).toEqual({ "open-inbox": "./dist/bin.js" });
  });

  it("serves the README's imports from one package, and its rule delivers only the urgent issue", async () => {
    const { openInbox, memoryStorage, callbackRuntime } = await import("@dholliday3/open-inbox");
    const { postgres, postgresOutbox, migrate } = await import("@dholliday3/open-inbox/pg");
    const { linear, resendInbound, posthog } = await import("@dholliday3/open-inbox/sources");
    const { openOutbox, slackDispatcher } = await import("@dholliday3/open-inbox/outbox");
    const { eveRuntime, outboxSendTool } = await import("@dholliday3/open-inbox/eve");
    for (const fn of [
      postgres,
      postgresOutbox,
      migrate,
      resendInbound,
      posthog,
      openOutbox,
      slackDispatcher,
    ]) {
      expect(fn).toBeTypeOf("function");
    }
    expect(eveRuntime).toBeTypeOf("function");
    expect(outboxSendTool).toBeTypeOf("function");

    const delivered: string[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [linear({ secret: "lin_wh_package" })],
      rules: [
        {
          name: "urgent-bugs",
          match: { type: "linear.issue.created", payload: { data: { priority: 1 } } },
          then: "deliver",
        },
      ],
      defaultAction: "keep",
      production: true,
      batch: { settleMs: 1, maxWaitMs: 10 },
      runtime: callbackRuntime(async ({ events }) => {
        delivered.push(...events.map((e) => `${e.rule}`));
      }),
    });
    const lin = fakeLinear("lin_wh_package");
    expect((await inbox.handle(lin.issueCreated(), { source: "linear" })).status).toBe(200);
    expect(
      (await inbox.handle(lin.issueCreated({ id: "low", priority: 3 }), { source: "linear" })).status,
    ).toBe(200);
    for (let i = 0; i < 100 && delivered.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await inbox.idle();
    const { events } = await inbox.inspect();
    await inbox.close();
    expect(delivered).toEqual(["urgent-bugs"]);
    expect(events.map((e) => e.status).sort()).toEqual(["delivered", "kept"]);
  });
});
