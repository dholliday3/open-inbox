import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["open-inbox-source"] },
  ssr: { resolve: { conditions: ["open-inbox-source"] } },
  test: {
    include: ["packages/*/test/**/*.test.ts", "testing/*/test/**/*.test.ts", "examples/*/test/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
