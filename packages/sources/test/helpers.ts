import type { Clock, SourcePack, SourceRequest } from "@dholliday3/open-inbox-core";

export const NOW = new Date("2026-12-17T09:00:00.000Z");

export async function toSourceRequest(request: Request, now = NOW): Promise<SourceRequest> {
  return {
    headers: request.headers,
    rawBody: new Uint8Array(await request.arrayBuffer()),
    url: new URL(request.url),
    tenant: "default",
    now,
  };
}

/** Verifies then parses, as the handler does. */
export async function accept(pack: SourcePack, request: Request, now = NOW) {
  const sr = await toSourceRequest(request, now);
  await pack.verify(sr);
  return pack.parse(sr);
}

/** The refusal code `verify` threw, or "accepted". */
export async function refusal(pack: SourcePack, request: Request, now = NOW): Promise<string> {
  const sr = await toSourceRequest(request, now);
  try {
    await pack.verify(sr);
    return "accepted";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== "string") throw error;
    return code;
  }
}

export const fixedClock = (at = NOW): Clock => ({ now: () => at, setTimer: () => () => {} });
