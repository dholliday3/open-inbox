import { inbox, outbox, runtime } from "../lib/inbox.ts";

export default runtime.sweep(inbox, { outbox });
