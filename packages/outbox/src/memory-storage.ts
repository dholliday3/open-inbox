import type { OutboxExpectation, OutboxLockResult, OutboxPatch, OutboxStorage } from "./interfaces.js";
import type { OutboxMessage } from "./types.js";

const k = (...parts: string[]) => JSON.stringify(parts);
const ms = (date: Date | null) => date?.getTime() ?? null;

/** Outbox storage in this process's memory: for tests, examples and trying things out. Lost on restart. */
export function memoryOutboxStorage(): OutboxStorage {
  const rows = new Map<string, OutboxMessage>();
  const byKey = new Map<string, string>();
  const locks = new Set<string>();
  const copy = <T>(value: T): T => structuredClone(value);
  const inTenant = (tenant: string, id: string) => {
    const row = rows.get(id);
    return row && row.tenant === tenant ? row : undefined;
  };
  const sentTo = (tenant: string, destination: string, recipient: string) =>
    [...rows.values()].filter(
      (r) =>
        r.tenant === tenant &&
        r.destination === destination &&
        r.recipient === recipient &&
        r.status === "sent" &&
        r.sentAt !== null,
    );
  const matches = (row: OutboxMessage, expect: OutboxExpectation) =>
    (expect.claimToken === undefined || row.claimToken === expect.claimToken) &&
    (expect.status === undefined || [expect.status].flat().includes(row.status)) &&
    (expect.approval === undefined || row.approval === expect.approval) &&
    (expect.attempts === undefined || row.attempts === expect.attempts);

  return {
    async insert(message) {
      const key = k(message.tenant, message.idempotencyKey);
      const existing = rows.get(byKey.get(key) ?? "");
      if (existing) {
        existing.duplicates += 1;
        return { inserted: false, message: copy(existing) };
      }
      rows.set(message.id, copy(message));
      byKey.set(key, message.id);
      return { inserted: true, message: copy(message) };
    },

    async claim({ now, leaseUntil, token, limit, tenant, ids }) {
      if (ids && tenant === undefined) throw new Error("A claim by ids needs a tenant.");
      const pool = ids ? ids.flatMap((id) => rows.get(id) ?? []) : [...rows.values()];
      const t = now.getTime();
      const claimed: OutboxMessage[] = [];
      for (const row of pool.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
        if (claimed.length >= limit) break;
        if (tenant !== undefined && row.tenant !== tenant) continue;
        if (row.leaseUntil !== null && row.leaseUntil.getTime() > t) continue;
        const due = row.notBefore === null || row.notBefore.getTime() <= t;
        const claimable =
          row.status === "sending" ||
          (row.status === "waiting_approval" && row.claimToken !== null) ||
          ((row.status === "queued" || row.status === "held" || row.status === "failed") && due);
        if (!claimable) continue;
        row.claimToken = token;
        row.leaseUntil = leaseUntil;
        claimed.push(copy(row));
      }
      return claimed;
    },

    async update(tenant, id, expect, patch: OutboxPatch) {
      const row = inTenant(tenant, id);
      if (!row || !matches(row, expect)) return false;
      for (const [field, v] of Object.entries(patch))
        if (v !== undefined) Object.assign(row, { [field]: copy(v) });
      return true;
    },

    async mergeDigest(digest, memberIds, token) {
      if (byKey.has(k(digest.tenant, digest.idempotencyKey))) return false;
      const members = memberIds.map((id) => inTenant(digest.tenant, id));
      if (members.some((m) => !m || m.claimToken !== token)) return false;
      rows.set(digest.id, copy(digest));
      byKey.set(k(digest.tenant, digest.idempotencyKey), digest.id);
      for (const m of members) {
        if (m)
          Object.assign(m, {
            status: "merged",
            reason: "digest",
            digestId: digest.id,
            notBefore: null,
            claimToken: null,
            leaseUntil: null,
          });
      }
      return true;
    },

    async sentTimes(tenant, destination, recipient, since) {
      return sentTo(tenant, destination, recipient)
        .flatMap((r) => (r.sentAt && r.sentAt.getTime() >= since.getTime() ? [new Date(r.sentAt)] : []))
        .sort((a, b) => a.getTime() - b.getTime());
    },

    async firstSentAt(tenant, destination, recipient) {
      const times = sentTo(tenant, destination, recipient).map((r) => ms(r.sentAt) ?? Infinity);
      return times.length > 0 ? new Date(Math.min(...times)) : null;
    },

    async withRecipientLock<T>(
      tenant: string,
      destination: string,
      recipient: string,
      fn: () => Promise<T>,
    ): Promise<OutboxLockResult<T>> {
      const key = k(tenant, destination, recipient);
      if (locks.has(key)) return { acquired: false };
      locks.add(key);
      try {
        return { acquired: true, value: await fn() };
      } finally {
        locks.delete(key);
      }
    },

    async list(query) {
      return [...rows.values()]
        .filter(
          (r) =>
            r.tenant === query.tenant &&
            (query.ids === undefined || query.ids.includes(r.id)) &&
            (query.destination === undefined || r.destination === query.destination) &&
            (query.recipient === undefined || r.recipient === query.recipient) &&
            (query.status === undefined || query.status.includes(r.status)),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(-(query.limit ?? rows.size))
        .map(copy);
    },
  };
}
