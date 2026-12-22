import type { OpenInboxError } from "@dholliday3/open-inbox";
import type { Pool } from "pg";
import type { InboxExtensionConfig, Schema } from "./config.js";
import type { Ready } from "./inbox.js";

/** What one mount has built. */
export interface MountState {
  building: Promise<Ready> | undefined;
  refused: OpenInboxError | undefined;
  pool: Pool | undefined;
}

interface Shared {
  /** The last config a mount file passed. */
  config: InboxExtensionConfig | undefined;
  states: WeakMap<InboxExtensionConfig, MountState>;
}

// On globalThis, because eve can load this package as two copies: one bound to the mount file's config, and one that
// the agent's own files import, which sees no config of its own.
const shared: Shared = (() => {
  const g = globalThis as unknown as Record<symbol, Shared | undefined>;
  const key = Symbol.for("@dholliday3/open-inbox-eve");
  g[key] ??= { config: undefined, states: new WeakMap() };
  return g[key];
})();

/** The schema, noting each config it accepts for a copy of this package that has none. */
export function remembering(schema: Schema<InboxExtensionConfig>): Schema<InboxExtensionConfig> {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      validate(value) {
        const result = standard.validate(value);
        if (!result.issues) shared.config = result.value;
        return result;
      },
    },
  };
}

export const mountedConfig = (): InboxExtensionConfig | undefined => shared.config;

export function stateOf(config: InboxExtensionConfig): MountState {
  let state = shared.states.get(config);
  if (!state) {
    state = { building: undefined, refused: undefined, pool: undefined };
    shared.states.set(config, state);
  }
  return state;
}
