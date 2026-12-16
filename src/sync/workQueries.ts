// The work board's three reads, on gc's bead endpoints. gc's lists have no
// "work items only" filter and no close time, so the board's rules are applied
// here, on what gc sends (all checked against a live v1.5.2 city):
//   - Ready: GET …/beads/ready answers every ready bead of the city and all its
//     rigs at once (gc's handler federates the city store, then each rig's), in
//     ready order (priority, then creation); it takes no rig, limit or filter;
//   - In progress and the closed seed: GET …/beads?status=…, newest created
//     first. Without `rig` gc federates every store into one list ordered by
//     creation, which a busy city's own order-run housekeeping (thousands of
//     closed beads) fills completely, so rig work is never on the first pages.
//     So these are read per scope: the city itself (`rig=<city name>`) and each
//     rig of the rigs list (`rig=<rig name>`), then merged by creation time;
//   - the infrastructure beads (ops.ts isInfrastructure) are dropped; the
//     closed seed reads further pages (up to SEED_MAX_PAGES per scope) to find
//     work beads behind them;
//   - a scope whose query gc refuses is reported with that scope's name and the
//     rest of the board stays; a transport failure fails the read as a whole.
// At most MAX_SCOPES scopes are read: the board's requests per refresh stay
// within SCOPES × SEED_MAX_PAGES however many rigs a city has.

import type { Listed, Unreadable } from "../gc/decode.ts";
import type { GcClient } from "../gc/client.ts";
import type { GcError } from "../gc/errors.ts";
import * as ops from "../gc/ops.ts";
import type * as T from "../gc/types.gen.ts";
import { err, ok, type Result } from "../result.ts";
import { backsOff } from "./backoff.ts";

/** A scope whose query gc refused, and why. */
export interface ScopeError {
  scope: string;
  error: GcError;
}

/**
 * A work column's beads as the board reads them: `hidden` infrastructure beads
 * gc listed were left out (0 for the closed seed, which reads past hundreds of
 * them), `more` says work beads beyond these exist, and `scopeErrors` the
 * scopes that could not be read.
 */
export type WorkList = Listed<T.ListBodyBead, T.Bead> & { hidden: number; more: boolean; scopeErrors: ScopeError[] };

/** Ready and in-progress columns download at most this many work beads. */
export const BOARD_LIMIT = 50;
/** The closed list keeps the newest this many closes, and is seeded with this many. */
export const MAX_CLOSED_RECENT = 20;
/** Beads asked of gc per scope for the In progress column: room for infrastructure beads among the work. */
export const WORK_FETCH_LIMIT = 200;
/** The closed seed reads pages of this many beads… */
export const SEED_PAGE = 100;
/** …at most this many pages per scope, however few work beads they hold. */
export const SEED_MAX_PAGES = 3;
/** The city and its first rigs: scopes beyond this are not read. */
export const MAX_SCOPES = 12;

/** The scopes of a city: itself, then its rigs by the rigs list's order, at most MAX_SCOPES. */
export function scopesOf(city: string, rigs: readonly string[]): string[] {
  return [city, ...rigs.filter((r) => r !== city)].slice(0, MAX_SCOPES);
}

const byNewest = (a: T.Bead, b: T.Bead): number => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);

/** The list's work beads, at most `limit` of them. */
function workOnly(list: Listed<T.ListBodyBead, T.Bead>, limit: number): WorkList {
  const work = list.items.filter((b) => !ops.isInfrastructure(b));
  return {
    ...list, items: work.slice(0, limit), hidden: list.items.length - work.length,
    more: work.length > limit || (list.next_cursor ?? "") !== "", scopeErrors: [],
  };
}

/** Every ready work bead, at most BOARD_LIMIT, in gc's ready order. */
export async function readyWork(c: GcClient, city: string): Promise<Result<WorkList, GcError>> {
  const r = await ops.listReadyBeads(c, city);
  return r.ok ? ok(workOnly(r.value, BOARD_LIMIT)) : r;
}

/**
 * Runs `read` for each scope and merges what comes back. A scope gc refused is
 * kept as a ScopeError; a cancelled or transport failure (which every later
 * scope would meet too) ends the whole read; all scopes failing is an error.
 */
async function eachScope(
  scopes: readonly string[],
  read: (scope: string) => Promise<Result<WorkList, GcError>>,
  limit: number,
): Promise<Result<WorkList, GcError>> {
  const items: T.Bead[] = [];
  const unreadable: Unreadable[] = [];
  const scopeErrors: ScopeError[] = [];
  const seen = new Set<string>();
  let hidden = 0;
  let more = false;
  let first: WorkList | null = null;
  for (const scope of scopes) {
    const r = await read(scope);
    if (!r.ok) {
      if (r.error.kind === "cancelled" || backsOff(r.error)) return r;
      scopeErrors.push({ scope, error: r.error });
      continue;
    }
    first ??= r.value;
    // Scopes are disjoint stores; an id is one bead, so a store listed twice counts once.
    items.push(...r.value.items.filter((b) => !seen.has(b.id) && seen.add(b.id)));
    unreadable.push(...r.value.unreadable);
    hidden += r.value.hidden;
    more ||= r.value.more;
  }
  const failed = scopeErrors[0];
  if (first === null) return failed === undefined ? err({ kind: "cancelled", url: "", reason: "abandoned" }) : err(failed.error);
  items.sort(byNewest);
  return ok({ ...first, items: items.slice(0, limit), unreadable, hidden, more: more || items.length > limit, scopeErrors });
}

/** The newest-created in-progress work beads of the city and its rigs, at most BOARD_LIMIT. */
export function inProgressWork(c: GcClient, city: string, scopes: readonly string[]): Promise<Result<WorkList, GcError>> {
  return eachScope(scopes, async (rig) => {
    const r = await ops.listBeads(c, city, { status: "in_progress", limit: WORK_FETCH_LIMIT, rig });
    return r.ok ? ok(workOnly(r.value, BOARD_LIMIT)) : r;
  }, BOARD_LIMIT);
}

/**
 * The newest-created closed work beads of the city and its rigs, at most
 * MAX_CLOSED_RECENT. `page` runs after each page (progress for the step's stall
 * watch); `more` says whether to go on (false once the step was abandoned).
 */
export function closedSeed(c: GcClient, city: string, scopes: readonly string[], page: () => void, more: () => boolean): Promise<Result<WorkList, GcError>> {
  return eachScope(scopes, (rig) => closedScope(c, city, rig, page, more), MAX_CLOSED_RECENT);
}

async function closedScope(c: GcClient, city: string, rig: string, page: () => void, more: () => boolean): Promise<Result<WorkList, GcError>> {
  const items: T.Bead[] = [];
  const unreadable: Unreadable[] = [];
  let cursor: string | undefined;
  for (let n = 0; ; n++) {
    const query = { status: "closed", limit: SEED_PAGE, rig };
    const r = await ops.listBeads(c, city, cursor === undefined ? query : { ...query, cursor });
    page();
    if (!r.ok) return r;
    const work = workOnly(r.value, Infinity);
    unreadable.push(...r.value.unreadable);
    items.push(...work.items);
    cursor = r.value.next_cursor;
    if (items.length >= MAX_CLOSED_RECENT || cursor === undefined || cursor === "" || n + 1 >= SEED_MAX_PAGES || !more()) {
      return ok({ ...r.value, items: items.slice(0, MAX_CLOSED_RECENT), unreadable, hidden: 0, more: items.length > MAX_CLOSED_RECENT || cursor !== undefined, scopeErrors: [] });
    }
  }
}
