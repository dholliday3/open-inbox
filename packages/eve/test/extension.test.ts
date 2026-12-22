import { describe, expect, it } from "vitest";
import { configSchema } from "../extension/lib/config.ts";

const validate = (value: unknown) => configSchema["~standard"].validate(value);
const messages = (value: unknown) => {
  const result = validate(value);
  return "issues" in result && result.issues ? result.issues.map((i) => i.message).join("\n") : "";
};

describe("the extension's config", () => {
  const destination = () => ({ channel: {} as never, target: {} });

  it("takes a mount with its secrets unset, as at build time", () => {
    const config = { databaseUrl: undefined, sources: { linear: { secret: undefined } }, destination };
    expect(validate(config)).toEqual({ value: config });
  });

  it.each([
    [{ sources: {} }, "destination is required"],
    [{ destination }, "sources is required"],
    [{ destination, sources: { slack: {} } }, 'Unknown source "slack"'],
    [{ destination, sources: {}, poolMax: 0 }, "poolMax must be a whole number"],
    [{ destination, sources: {}, migrate: "yes" }, "migrate must be true or false"],
    [{ destination, sources: {}, onReady: "x" }, "onReady must be a function"],
    [{ destination, sources: {}, spent: { turnsPerRoutePerHour: 6 } }, 'Unknown option "spent"'],
    [null, "Pass inbox("],
    [{ destination, sources: {}, outbox: {} }, "outbox.destinations names at least one"],
    [
      { destination, sources: {}, outbox: { destinations: { a: {} }, toolDestinations: [] } },
      "toolDestinations lists",
    ],
    [
      { destination, sources: {}, outbox: { destinations: { a: {} }, toolDestinations: ["b"] } },
      "toolDestinations lists",
    ],
    [
      { destination, sources: {}, tenancy: {}, outbox: { destinations: { a: {} } } },
      "outbox.tenant is required",
    ],
  ])("refuses %j", (config, message) => {
    expect(messages(config)).toContain(message);
  });
});
