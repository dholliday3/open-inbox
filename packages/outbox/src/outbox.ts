import { createHash } from "node:crypto";
import {
  backoffMs,
  DEFAULT_TENANT,
  isRefusal,
  OpenInboxError,
  Refusal,
  type Urgency,
} from "@dholliday3/open-inbox-core";
import { OUTBOX_DEFAULTS } from "./defaults.js";
import type { OutboxQuery } from "./interfaces.js";
import { type OutboxOptions, type ResolvedOutboxOptions, resolveOutboxOptions } from "./options.js";
import { quietRuleFor, quietUntil } from "./quiet-hours.js";
import type { HoldReason, OutboxMessage, OutboxStatus, SendInput } from "./types.js";

export interface OutboxEventMap {
  queued: { message: OutboxMessage };
  duplicate: { message: OutboxMessage };
  refused: { message: OutboxMessage; code: string };
  waiting_approval: { message: OutboxMessage };
  approved: { message: OutboxMessage };
  declined: { message: OutboxMessage };
  held: { message: OutboxMessage; reason: HoldReason; until: Date };
  merged: { digest: OutboxMessage; members: OutboxMessage[] };
  sent: { message: OutboxMessage };
  failed: { message: OutboxMessage; error: string };
  dead: { message: OutboxMessage; error: string };
}
export type OutboxEventName = keyof OutboxEventMap;

export interface DispatchSummary {
  claimed: number;
  sent: number;
  held: number;
  merged: number;
  refused: number;
  waitingApproval: number;
  declined: number;
  failed: number;
  dead: number;
  /** Claimed but left for another caller already working on the same recipient. */
  busy: number;
}

export interface OutboxInspectQuery {
  tenant?: string;
  ids?: string[];
  destination?: string;
  recipient?: string;
  status?: OutboxStatus[];
  limit?: number;
}

export interface Outbox {
  /** Enqueues once per `(tenant, idempotencyKey)` and returns the stored message. Sends nothing by itself. */
  send(input: SendInput): Promise<OutboxMessage>;
  /** Runs the policies on what's due and sends what passes. */
  dispatch(options?: { tenant?: string; ids?: string[]; limit?: number }): Promise<DispatchSummary>;
  /** Dispatches until nothing due is left. Run it on a schedule. */
  sweep(options?: { limit?: number }): Promise<DispatchSummary>;
  /**
   * Answers a message in `waiting_approval`. `yes` queues it and dispatches it at once; `no` declines it.
   * Returns null if the message isn't waiting for an answer (unknown, or already answered).
   */
  decide(input: {
    tenant?: string;
    id: string;
    answer: "yes" | "no";
    by?: string;
  }): Promise<OutboxMessage | null>;
  inspect(query?: OutboxInspectQuery): Promise<{ messages: OutboxMessage[] }>;
  on<N extends OutboxEventName>(name: N, handler: (payload: OutboxEventMap[N]) => void): () => void;
}

const DAY_MS = 86_400_000;
const MAX_KEY = 256;

/** The key a dispatcher passes to the provider: a hash of the tenant and the message's idempotency key. */
export function providerKey(message: Pick<OutboxMessage, "tenant" | "idempotencyKey">): string {
  return createHash("sha256")
    .update(JSON.stringify([message.tenant, message.idempotencyKey]))
    .digest("hex");
}

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Postgres text can't hold NUL, so no stored string may carry one. */
const NUL = "\u0000";
const hasNul = (v: unknown) => typeof v === "string" && v.includes(NUL);

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.replaceAll(NUL, "").slice(0, 500);
  return "non-error thrown";
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);
const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
const recipientId = (m: OutboxMessage) => JSON.stringify([m.tenant, m.destination, m.recipient]);

/** unmeasured: the inbox's busy retry, so waiters don't spin while a holder sends. */
const SWEEP_BUSY_RETRY_MS = 100;
/** unmeasured: short of a serverless function's timeout; anything longer is the next sweep's. */
const SWEEP_BUSY_WAIT_MS = 5_000;

function emptySummary(): DispatchSummary {
  return {
    claimed: 0,
    sent: 0,
    held: 0,
    merged: 0,
    refused: 0,
    waitingApproval: 0,
    declined: 0,
    failed: 0,
    dead: 0,
    busy: 0,
  };
}

export function openOutbox(options: OutboxOptions): Outbox {
  const o: ResolvedOutboxOptions = resolveOutboxOptions(options);
  const { storage, clock, logger } = o;
  const handlers = new Map<OutboxEventName, Set<(payload: never) => void>>();

  function emit<N extends OutboxEventName>(name: N, payload: OutboxEventMap[N]): void {
    for (const handler of handlers.get(name) ?? []) {
      try {
        (handler as (p: OutboxEventMap[N]) => void)(payload);
      } catch (error) {
        logger.error("outbox event handler threw", { event: name, error: errorName(error) });
      }
    }
  }

  function tenantOf(tenant: string | undefined): string {
    if (tenant !== undefined) return tenant;
    if (o.tenancy) throw new OpenInboxError("config_error", "Tenancy is on, so pass the tenant.", ["tenant"]);
    return DEFAULT_TENANT;
  }

  async function send(input: SendInput): Promise<OutboxMessage> {
    const i = (isObject(input) ? input : {}) as Partial<SendInput>;
    const tenant = tenantOf(i.tenant);
    const bad: string[] = [];
    const nonEmpty = (v: unknown) => typeof v === "string" && v !== "";
    if (!nonEmpty(i.destination) || !o.destinations.has(i.destination as string)) bad.push("destination");
    if (!nonEmpty(i.recipient)) bad.push("recipient");
    if (!nonEmpty(i.body)) bad.push("body");
    if (i.subject !== undefined && typeof i.subject !== "string") bad.push("subject");
    if (i.meta !== undefined && !isObject(i.meta)) bad.push("meta");
    if (i.urgency !== undefined && i.urgency !== "normal" && i.urgency !== "high") bad.push("urgency");
    if (!nonEmpty(i.idempotencyKey) || (i.idempotencyKey as string).length > MAX_KEY)
      bad.push("idempotencyKey");
    for (const field of ["destination", "recipient", "body", "subject", "idempotencyKey"] as const) {
      if (hasNul(i[field]) && !bad.includes(field)) bad.push(field);
    }
    if (isObject(i.meta) && JSON.stringify(i.meta).includes("\\u0000") && !bad.includes("meta"))
      bad.push("meta");
    if (bad.length > 0) {
      throw new Refusal(
        "bad_request",
        `The outbox message is missing or has bad fields: ${bad.join(", ")}. The destination must be configured, the idempotency key at most ${MAX_KEY} characters, and no field may contain a NUL character.`,
      );
    }
    const now = clock.now();
    const row: OutboxMessage = {
      id: o.ids(),
      tenant,
      destination: i.destination as string,
      recipient: i.recipient as string,
      kind: "message",
      subject: i.subject ?? null,
      body: i.body as string,
      meta: i.meta ?? null,
      urgency: (i.urgency ?? "normal") as Urgency,
      status: "queued",
      reason: null,
      error: null,
      approval: "unchecked",
      decidedBy: null,
      notBefore: null,
      attempts: 0,
      idempotencyKey: i.idempotencyKey as string,
      inputHash: hashOf([
        i.destination,
        i.recipient,
        i.subject ?? null,
        i.body,
        i.meta ?? null,
        i.urgency ?? "normal",
      ]),
      providerMessageId: null,
      sentAt: null,
      createdAt: now,
      paced: false,
      digestId: null,
      memberIds: [],
      duplicates: 0,
      claimToken: null,
      leaseUntil: null,
    };
    const { inserted, message } = await storage.insert(row);
    if (!inserted && message.inputHash !== row.inputHash) {
      throw new Refusal(
        "bad_request",
        "This idempotency key was already used for a different message. Use a new key for new content.",
      );
    }
    logger.info(inserted ? "outbox message queued" : "outbox duplicate", {
      id: message.id,
      destination: message.destination,
    });
    emit(inserted ? "queued" : "duplicate", { message });
    return message;
  }

  async function dispatch(
    opts: { tenant?: string; ids?: string[]; limit?: number } = {},
  ): Promise<DispatchSummary> {
    const summary = emptySummary();
    const now = clock.now();
    const token = o.ids();
    const leaseUntil = new Date(now.getTime() + o.leaseMs);
    const claimed = await storage.claim({
      now,
      leaseUntil,
      token,
      limit: opts.limit ?? OUTBOX_DEFAULTS.dispatchLimit,
      // Ids are unique only within a tenant, so a claim by id always names one.
      ...(opts.ids !== undefined
        ? { tenant: tenantOf(opts.tenant), ids: opts.ids }
        : opts.tenant !== undefined
          ? { tenant: opts.tenant }
          : {}),
    });
    summary.claimed = claimed.length;
    const groups = new Map<string, OutboxMessage[]>();
    for (const m of claimed) groups.set(recipientId(m), [...(groups.get(recipientId(m)) ?? []), m]);

    for (const group of groups.values()) {
      const first = group[0] as OutboxMessage;
      const run = new Run(token, leaseUntil, summary);
      const locked = await storage.withRecipientLock(first.tenant, first.destination, first.recipient, () =>
        run.group(group),
      );
      if (!locked.acquired) {
        summary.busy += group.length;
        for (const m of group) {
          await storage.update(m.tenant, m.id, { claimToken: token }, { claimToken: null, leaseUntil: null });
        }
      }
    }
    return summary;
  }

  /** One claim's work: every decision is written with the claim token as its expectation. */
  class Run {
    private readonly token: string;
    private readonly leaseUntil: Date;
    private readonly summary: DispatchSummary;
    constructor(token: string, leaseUntil: Date, summary: DispatchSummary) {
      this.token = token;
      this.leaseUntil = leaseUntil;
      this.summary = summary;
    }

    private async finish(m: OutboxMessage, patch: Partial<OutboxMessage>): Promise<OutboxMessage | null> {
      const ok = await storage.update(
        m.tenant,
        m.id,
        { claimToken: this.token },
        { ...patch, claimToken: null, leaseUntil: null },
      );
      if (!ok) {
        logger.warn("outbox claim lost", { id: m.id });
        return null;
      }
      const done = { ...m, ...patch, claimToken: null, leaseUntil: null };
      logger.info(`outbox message ${done.status}`, {
        id: done.id,
        destination: done.destination,
        reason: done.reason,
        attempts: done.attempts,
      });
      return done;
    }

    private async hold(
      m: OutboxMessage,
      reason: HoldReason,
      until: Date,
      extra: Partial<OutboxMessage> = {},
    ) {
      const done = await this.finish(m, { ...extra, status: "held", reason, notBefore: until });
      if (!done) return;
      this.summary.held += 1;
      emit("held", { message: done, reason, until });
    }

    async group(group: OutboxMessage[]): Promise<void> {
      const head = group[0] as OutboxMessage;
      const now = clock.now();
      const held = await storage.list({
        tenant: head.tenant,
        destination: head.destination,
        recipient: head.recipient,
        status: ["held"],
      });
      const mine = new Set(group.map((m) => m.id));
      const due = (m: OutboxMessage) => m.notBefore === null || m.notBefore <= now;
      const siblings = held.filter((m) => m.paced && due(m) && !mine.has(m.id)).map((m) => m.id);
      if (siblings.length > 0) {
        const more = await storage.claim({
          now,
          leaseUntil: this.leaseUntil,
          token: this.token,
          limit: siblings.length,
          tenant: head.tenant,
          ids: siblings,
        });
        this.summary.claimed += more.length;
        group.push(...more);
        group.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      }
      const waiting = held.filter((m) => m.paced && !due(m) && m.notBefore !== null);
      let digestAt =
        waiting.length > 0 ? new Date(Math.min(...waiting.map((m) => m.notBefore?.getTime() ?? 0))) : null;

      const ready: OutboxMessage[] = [];
      const retries: OutboxMessage[] = [];
      for (const m of group) {
        // A send cut off by a crash: the provider's idempotency key covers the repeat.
        if (m.status === "sending") await this.deliver(m);
        else {
          const passed = await this.screen(m);
          if (passed) (m.attempts > 0 ? retries : ready).push(passed);
        }
      }

      // A person approved each of these as written, so none is paced into a digest they never saw.
      const bypass = (m: OutboxMessage) =>
        m.kind === "digest" || m.urgency === "high" || m.approval === "yes" || o.pacing === false;
      const out = [...retries, ...ready.filter(bypass)];
      const paceable = ready.filter((m) => !bypass(m));
      const pacing = o.pacing;
      if (pacing !== false && paceable.length > 0) {
        if (paceable.some((m) => m.paced)) {
          const release = paceable.length === 1 ? paceable[0] : await this.merge(paceable);
          if (release) out.push(release);
        } else {
          const since = new Date(now.getTime() - pacing.perMs);
          const recent = (await storage.sentTimes(head.tenant, head.destination, head.recipient, since)).map(
            (d) => d.getTime(),
          );
          for (const m of paceable) {
            if (digestAt === null && recent.length < pacing.messages) {
              out.push(m);
              recent.push(now.getTime());
              continue;
            }
            const paceFree = (recent[recent.length - pacing.messages] ?? now.getTime()) + pacing.perMs;
            digestAt ??= new Date(Math.max(now.getTime() + o.digestAfterMs, paceFree));
            await this.hold(m, "pacing", digestAt, { paced: true });
          }
        }
      }
      for (const m of out) await this.budgetThenDeliver(m);
    }

    /** beforeSend, approval and quiet hours. Returns the message if it may go on. */
    private async screen(input: OutboxMessage): Promise<OutboxMessage | null> {
      let m = input;
      if (m.approval === "unchecked") {
        try {
          if (o.beforeSend) {
            const result = await o.beforeSend(structuredClone(m));
            if (isRefusal(result)) {
              const done = await this.finish(m, {
                status: "refused",
                reason: result.code,
                error: result.message,
              });
              if (done) {
                this.summary.refused += 1;
                emit("refused", { message: done, code: result.code });
              }
              return null;
            }
            m = { ...m, body: result.body, subject: result.subject };
          }
          const dispatcher = o.destinations.get(m.destination);
          const needs =
            o.requiresApproval.has(m.destination) ||
            (dispatcher !== undefined && o.requiresApproval.has(dispatcher.kind));
          if (needs) {
            const approved = await this.askApproval(m);
            if (!approved) return null;
            m = approved;
          } else {
            const ok = await storage.update(
              m.tenant,
              m.id,
              { claimToken: this.token },
              { body: m.body, subject: m.subject, approval: "not_required" },
            );
            if (!ok) return null;
            m = { ...m, approval: "not_required" };
          }
        } catch (error) {
          logger.warn("outbox check failed", { id: m.id, error: errorName(error) });
          const attempts = input.attempts + 1;
          if (attempts >= o.retry.attempts) {
            const done = await this.finish(input, {
              status: "dead",
              reason: "check_failed",
              error: errorText(error),
              attempts,
              approval: "unchecked",
              notBefore: null,
            });
            if (done) {
              this.summary.dead += 1;
              emit("dead", { message: done, error: done.error ?? "" });
            }
            return null;
          }
          const wait = Math.max(1, backoffMs(attempts, o.retry.baseMs, o.retry.maxMs));
          // `approve` may have marked the row pending before it threw; the retry asks again.
          await this.hold(input, "check_failed", new Date(clock.now().getTime() + wait), {
            attempts,
            approval: "unchecked",
          });
          return null;
        }
      }
      if (m.approval !== "yes" && m.approval !== "not_required") return null;
      const rule = quietRuleFor(o.quietHours, m.destination, m.recipient);
      const until = rule ? quietUntil(clock.now(), rule) : null;
      if (until) {
        await this.hold(m, "quiet_hours", until);
        return null;
      }
      return m;
    }

    /**
     * Marks the row waiting before calling `approve`, so a `decide` that lands while `approve` runs is
     * never lost. Returns the message if it may go on.
     */
    private async askApproval(m: OutboxMessage): Promise<OutboxMessage | null> {
      const asking = { claimToken: this.token, status: "waiting_approval" as const };
      const marked = await storage.update(
        m.tenant,
        m.id,
        { claimToken: this.token },
        {
          status: "waiting_approval",
          approval: "pending",
          reason: "waiting_approval",
          body: m.body,
          subject: m.subject,
          notBefore: null,
        },
      );
      if (!marked) return null;
      const answer = o.approve ? await o.approve(structuredClone(m)) : "no";
      if (answer !== "yes" && answer !== "no" && answer !== "pending") throw new Error("bad approval answer");
      const released = { claimToken: null, leaseUntil: null };
      const patch =
        answer === "yes"
          ? { status: "queued" as const, approval: "yes" as const, reason: null }
          : answer === "no"
            ? { status: "declined" as const, approval: "no" as const, reason: "declined", ...released }
            : released;
      if (!(await storage.update(m.tenant, m.id, asking, patch))) {
        // `decide` answered while `approve` ran: go by its answer.
        const [row] = await storage.list({ tenant: m.tenant, ids: [m.id] });
        if (row?.claimToken !== this.token || row.status !== "queued" || row.approval !== "yes") return null;
        return row;
      }
      const done: OutboxMessage = { ...m, status: "waiting_approval", approval: "pending", ...patch };
      if (answer === "yes") return done;
      if (answer === "no") {
        this.summary.declined += 1;
        emit("declined", { message: done });
      } else {
        this.summary.waitingApproval += 1;
        emit("waiting_approval", { message: done });
      }
      logger.info(`outbox message ${done.status}`, { id: done.id, destination: done.destination });
      return null;
    }

    private async merge(members: OutboxMessage[]): Promise<OutboxMessage | null> {
      const head = members[0] as OutboxMessage;
      const content = o.formatDigest(members.map((m) => structuredClone(m)));
      const ids = members.map((m) => m.id);
      const key = createHash("sha256")
        .update([...ids].sort().join("\n"))
        .digest("hex");
      const digest: OutboxMessage = {
        ...head,
        id: o.ids(),
        kind: "digest",
        subject: content.subject,
        body: content.body,
        meta: content.meta,
        urgency: "normal",
        status: "queued",
        reason: null,
        error: null,
        approval: members.every((m) => m.approval === "not_required") ? "not_required" : "yes",
        decidedBy: null,
        notBefore: null,
        attempts: 0,
        idempotencyKey: `digest:${key}`,
        inputHash: key,
        providerMessageId: null,
        sentAt: null,
        createdAt: clock.now(),
        paced: false,
        digestId: null,
        memberIds: ids,
        duplicates: 0,
        claimToken: this.token,
        leaseUntil: this.leaseUntil,
      };
      if (!(await storage.mergeDigest(digest, ids, this.token))) {
        logger.warn("outbox digest not merged", { id: head.id });
        return null;
      }
      this.summary.merged += members.length;
      logger.info("outbox digest made", {
        id: digest.id,
        destination: digest.destination,
        members: ids.length,
      });
      emit("merged", {
        digest,
        members: members.map((m) => ({
          ...m,
          status: "merged",
          digestId: digest.id,
          claimToken: null,
          leaseUntil: null,
        })),
      });
      return digest;
    }

    private async budgetThenDeliver(m: OutboxMessage): Promise<void> {
      const quiet = o.startQuiet;
      if (quiet !== false) {
        const now = clock.now();
        const first = await storage.firstSentAt(m.tenant, m.destination, m.recipient);
        if (first === null || now.getTime() - first.getTime() < quiet.days * DAY_MS) {
          const times = await storage.sentTimes(
            m.tenant,
            m.destination,
            m.recipient,
            new Date(now.getTime() - DAY_MS + 1),
          );
          if (times.length >= quiet.perDay) {
            const oldest = times[times.length - quiet.perDay] as Date;
            await this.hold(m, "start_quiet", new Date(oldest.getTime() + DAY_MS));
            return;
          }
        }
      }
      await this.deliver(m);
    }

    private async deliver(m: OutboxMessage): Promise<void> {
      const attempts = m.attempts + 1;
      const ok = await storage.update(
        m.tenant,
        m.id,
        { claimToken: this.token },
        {
          status: "sending",
          attempts,
          notBefore: null,
          leaseUntil: new Date(clock.now().getTime() + o.leaseMs),
        },
      );
      if (!ok) return;
      const sending: OutboxMessage = { ...m, status: "sending", attempts, notBefore: null };
      const dispatcher = o.destinations.get(m.destination);
      try {
        if (!dispatcher) throw new OpenInboxError("config_error", `No destination named "${m.destination}".`);
        const result = await withSendTimeout((signal) =>
          dispatcher.send({ message: structuredClone(sending), idempotencyKey: providerKey(m), signal }),
        );
        const patch = {
          status: "sent" as const,
          reason: null,
          error: null,
          providerMessageId: String(result.providerMessageId).replaceAll(NUL, ""),
          sentAt: clock.now(),
          claimToken: null,
          leaseUntil: null,
        };
        // Expect this attempt, not the claim: the send happened, so it must be recorded even if the claim moved.
        const recorded = await storage.update(m.tenant, m.id, { status: "sending", attempts }, patch);
        if (!recorded) logger.warn("outbox sent but not recorded", { id: m.id });
        const done = recorded ? { ...sending, ...patch } : null;
        if (done) {
          logger.info("outbox message sent", { id: done.id, destination: done.destination, attempts });
          this.summary.sent += 1;
          emit("sent", { message: done });
        }
      } catch (error) {
        const permanent = !dispatcher || (error instanceof Error && error.name === "PermanentDispatchError");
        const dead = permanent || attempts >= o.retry.attempts;
        const text = errorText(error);
        const notBefore = dead
          ? null
          : new Date(clock.now().getTime() + backoffMs(attempts, o.retry.baseMs, o.retry.maxMs));
        const done = await this.finish(sending, {
          status: dead ? "dead" : "failed",
          reason: dead ? (permanent ? "permanent_error" : "retries_exhausted") : "dispatch_failed",
          error: text,
          notBefore,
        });
        logger.warn(dead ? "outbox message dead" : "outbox dispatch failed", {
          id: m.id,
          destination: m.destination,
          attempt: attempts,
          error: errorName(error),
        });
        if (!done) return;
        this.summary[dead ? "dead" : "failed"] += 1;
        emit(dead ? "dead" : "failed", { message: done, error: text });
      }
    }
  }

  /** Aborts the dispatcher's signal at `sendTimeoutMs` and stops waiting for it then. */
  async function withSendTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let cancel = () => {};
    const timedOut = new Promise<never>((_, reject) => {
      cancel = clock.setTimer(() => {
        const error = new Error(`The send took longer than ${o.sendTimeoutMs} ms.`);
        error.name = "TimeoutError";
        controller.abort(error);
        reject(error);
      }, o.sendTimeoutMs);
    });
    try {
      return await Promise.race([fn(controller.signal), timedOut]);
    } finally {
      cancel();
    }
  }

  async function sweep(opts: { limit?: number } = {}): Promise<DispatchSummary> {
    const limit = opts.limit ?? OUTBOX_DEFAULTS.dispatchLimit;
    const total = emptySummary();
    const giveUpAt = Date.now() + SWEEP_BUSY_WAIT_MS;
    for (;;) {
      const s = await dispatch({ limit });
      for (const key of Object.keys(total) as (keyof DispatchSummary)[]) total[key] += s[key];
      // A busy recipient's holder sends only what it claimed, so a message queued since is ours to send.
      if (s.busy > 0 && Date.now() < giveUpAt) {
        await new Promise((resolve) => setTimeout(resolve, SWEEP_BUSY_RETRY_MS));
        continue;
      }
      if (s.claimed < limit || s.busy >= s.claimed) return total;
    }
  }

  async function decide(input: {
    tenant?: string;
    id: string;
    answer: "yes" | "no";
    by?: string;
  }): Promise<OutboxMessage | null> {
    const tenant = tenantOf(input.tenant);
    if (input.answer !== "yes" && input.answer !== "no") {
      throw new Refusal("bad_request", 'An approval answer is "yes" or "no".');
    }
    const yes = input.answer === "yes";
    const ok = await storage.update(
      tenant,
      input.id,
      { status: "waiting_approval" },
      yes
        ? { status: "queued", approval: "yes", reason: "approved", decidedBy: input.by ?? null }
        : { status: "declined", approval: "no", reason: "declined", decidedBy: input.by ?? null },
    );
    if (!ok) return null;
    const [message] = await storage.list({ tenant, ids: [input.id] });
    if (!message) return null;
    logger.info(yes ? "outbox message approved" : "outbox message declined", { id: message.id });
    emit(yes ? "approved" : "declined", { message });
    if (!yes) return message;
    await dispatch({ tenant, ids: [input.id] });
    const [after] = await storage.list({ tenant, ids: [input.id] });
    return after ?? message;
  }

  return {
    send,
    dispatch,
    sweep,
    decide,
    async inspect(query = {}) {
      const q: OutboxQuery = { tenant: tenantOf(query.tenant) };
      if (query.ids !== undefined) q.ids = query.ids;
      if (query.destination !== undefined) q.destination = query.destination;
      if (query.recipient !== undefined) q.recipient = query.recipient;
      if (query.status !== undefined) q.status = query.status;
      if (query.limit !== undefined) q.limit = query.limit;
      return { messages: await storage.list(q) };
    },
    on(name, handler) {
      let set = handlers.get(name);
      if (!set) {
        set = new Set();
        handlers.set(name, set);
      }
      set.add(handler as (payload: never) => void);
      return () => set.delete(handler as (payload: never) => void);
    },
  };
}
