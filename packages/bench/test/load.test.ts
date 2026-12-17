import { describe, expect, it } from "vitest";
import { runLoad } from "../src/load.ts";

const databaseUrl = process.env.OPEN_INBOX_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("load bench", () => {
  it("delivers every signed webhook exactly once", async () => {
    const result = await runLoad({
      connectionString: databaseUrl as string,
      rate: 40,
      seconds: 2,
      routes: 80,
      batch: { settleMs: 200, maxWaitMs: 2_000, maxEvents: 50 },
    });
    expect(result.refused).toBe(0);
    expect(result.accepted).toBe(result.sent);
    expect(result.delivered).toBe(result.accepted);
    expect(result.lost).toBe(0);
    expect(result.deliveredTwice).toBe(0);
    expect(result.earlyBatches).toBe(0);
    expect(result.lagMs.p95).toBeLessThan(200);
  });
});
