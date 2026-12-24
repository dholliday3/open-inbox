import type { Inbox } from "@dholliday3/open-inbox";

/** Test-only secret; a real agent reads its secret from the environment in the mount file. */
export const LINEAR_SECRET = "lin_wh_example_secret";

/** The example inbox's settle window, which the evals wait out. */
export const SETTLE_MS = 500;

interface Lab {
  /** What the agent sent through the outbox. */
  sentToLab: Array<{ recipient: string; body: string }>;
  /** The inbox the mount built, kept for the lab's state route. */
  handle: { inbox?: Inbox | null };
}

// On globalThis, because `eve dev` and `eve eval` can load the mount file and the lab channel with a copy of this
// file each.
const shared = globalThis as typeof globalThis & { openInboxLab?: Lab };
shared.openInboxLab ??= { sentToLab: [], handle: {} };
export const { sentToLab, handle } = shared.openInboxLab;
