import type { Inbox } from "@dholliday3/open-inbox";

/** Test-only secret; a real agent reads its secret from the environment in the mount file. */
export const LINEAR_SECRET = "lin_wh_example_secret";

/** The example inbox's settle window, which the evals wait out. */
export const SETTLE_MS = 500;

export const sentToLab: Array<{ recipient: string; body: string }> = [];

/** The inbox the mount built, kept for the lab's state route. */
export const handle: { inbox?: Inbox | null } = {};
