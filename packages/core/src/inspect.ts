import { fitRouteKey } from "./clean.js";
import type { Storage } from "./interfaces.js";
import type { Batch, EventStatus, InboxEvent, Route } from "./types.js";

export interface InspectQuery {
  tenant?: string;
  routeKey?: string;
  source?: string;
  status?: EventStatus[];
  eventIds?: string[];
  /** The newest this many events, oldest of them first. Default 100. */
  limit?: number;
}

export interface Inspection {
  events: InboxEvent[];
  batches: Batch[];
  route: Route | null;
}

/** What arrived for one tenant, what was decided and why, and the batches it went out in. */
export async function inspectLedger(
  storage: Storage,
  tenant: string,
  query: Omit<InspectQuery, "tenant"> = {},
): Promise<Inspection> {
  const limit = query.limit ?? 100;
  const routeKey = query.routeKey === undefined ? undefined : fitRouteKey(query.routeKey);
  const events = await storage.listEvents({
    tenant,
    ...(routeKey !== undefined ? { routeKey } : {}),
    ...(query.source !== undefined ? { source: query.source } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.eventIds !== undefined ? { eventIds: query.eventIds } : {}),
    limit,
  });
  const batchIds = [...new Set(events.flatMap((e) => (e.batchId ? [e.batchId] : [])))];
  const batches =
    routeKey !== undefined
      ? await storage.listBatches({ tenant, routeKey, limit })
      : batchIds.length > 0
        ? await storage.listBatches({ tenant, batchIds, limit: batchIds.length })
        : [];
  const route = routeKey !== undefined ? await storage.getRoute(tenant, routeKey) : null;
  return { events, batches, route };
}
