export type RefusalCode =
  | "bad_signature"
  | "stale_timestamp"
  | "unknown_source"
  | "unsigned_in_production"
  | "tenant_mismatch"
  | "over_budget"
  | "too_large"
  | "bad_request"
  | "not_allowed";

const STATUS: Record<RefusalCode, number> = {
  bad_signature: 401,
  stale_timestamp: 401,
  unsigned_in_production: 401,
  unknown_source: 404,
  tenant_mismatch: 403,
  over_budget: 429,
  too_large: 413,
  bad_request: 400,
  not_allowed: 403,
};

/** A request open-inbox refused. The message says what failed and what to do. */
export class Refusal extends Error {
  override readonly name = "Refusal";
  readonly code: RefusalCode;

  constructor(code: RefusalCode, message: string) {
    super(message);
    this.code = code;
  }

  get status(): number {
    return STATUS[this.code];
  }

  toJSON(): { code: RefusalCode; message: string } {
    return { code: this.code, message: this.message };
  }
}

export function isRefusal(error: unknown): error is Refusal {
  return error instanceof Error && error.name === "Refusal" && typeof (error as Refusal).code === "string";
}

export type OpenInboxErrorCode = "config_error" | "storage_error";

/** A mistake in configuration or storage; never a decision about an event. */
export class OpenInboxError extends Error {
  override readonly name = "OpenInboxError";
  readonly code: OpenInboxErrorCode;
  /** The fields at fault, each named by its path (for example `rules[2].then`). */
  readonly fields: string[];

  constructor(code: OpenInboxErrorCode, message: string, fields: string[] = []) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}
