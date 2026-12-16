// The work board's three reads, on gc's bead endpoints. gc's lists have no
// "work items only" filter and no close time, so the board's rules are applied
// here, on what gc sends:
//   - Ready: GET …/beads/ready answers every ready bead at once, in gc's ready
//     order (priority, then creation); it takes no limit or filter;
//   - In progress: GET …/beads?status=in_progress, newest created first, one
//     page of WORK_FETCH_LIMIT (the lists federate every rig of the city);
//   - the closed seed: GET …/beads?status=closed, newest created first. gc has
//     no close time, so this is creation order, and the infrastructure beads
//     among the closed ones (session beads, in a busy city nearly all of them)
//     are skipped by reading further pages, up to SEED_MAX_PAGES;
//   - every list is cut to its work beads (ops.ts INFRASTRUCTURE_BEAD_TYPES)
//     and to at most `limit` of them.

import type { Listed, Unreadable } from "../gc/decode.ts";
import type { GcClient } from "../gc/client.ts";
import type { GcError } from "../gc/errors.ts";
import * as ops from "../gc/ops.ts";
import type * as T from "../gc/types.gen.ts";
import { ok, type Result } from "../result.ts";

/**
 * A work column's beads as the board reads them: `hidden` infrastructure beads
 * gc listed were left out (0 for the closed seed, which reads past hundreds of
 * them), and `more` says work beads beyond these exist.
 */
export type WorkList = Listed<T.ListBodyBead, T.Bead> & { hidden: number; more: boolean };

/** Ready and in-progress columns download at most this many work beads. */
export const BOARD_LIMIT = 50;
/** The closed list keeps the newest this many closes, and is seeded with this many. */
export const MAX_CLOSED_RECENT = 20;
/** Beads asked of gc for the In progress column: room for infrastructure beads among the work. */
export const WORK_FETCH_LIMIT = 200;
/** The closed seed reads pages of this many beads… */
export const SEED_PAGE = 100;
/** …and at most this many pages, however few work beads they hold. */
export const SEED_MAX_PAGES = 3;

const INFRASTRUCTURE: ReadonlySet<string> = new Set(ops.INFRASTRUCTURE_BEAD_TYPES);

/** The list's work beads, at most `limit` of them. */
function workOnly(list: Listed<T.ListBodyBead, T.Bead>, limit: number): WorkList {
  const work = list.items.filter((b) => !INFRASTRUCTURE.has(b.issue_type));
  return { ...list, items: work.slice(0, limit), hidden: list.items.length - work.length, more: work.length > limit || (list.next_cursor ?? "") !== "" };
}

/** Every ready work bead, at most BOARD_LIMIT, in gc's ready order. */
export async function readyWork(c: GcClient, city: string): Promise<Result<WorkList, GcError>> {
  const r = await ops.listReadyBeads(c, city);
  return r.ok ? ok(workOnly(r.value, BOARD_LIMIT)) : r;
}

/** The newest-created in-progress work beads, at most BOARD_LIMIT. */
export async function inProgressWork(c: GcClient, city: string): Promise<Result<WorkList, GcError>> {
  const r = await ops.listBeads(c, city, { status: "in_progress", limit: WORK_FETCH_LIMIT });
  return r.ok ? ok(workOnly(r.value, BOARD_LIMIT)) : r;
}

/**
 * The newest-created closed work beads, at most MAX_CLOSED_RECENT. `page` runs
 * after each page (progress for the step's stall watch); `more` says whether
 * to go on to another page (false once the step was abandoned).
 */
export async function closedSeed(c: GcClient, city: string, page: () => void, more: () => boolean): Promise<Result<WorkList, GcError>> {
  const items: T.Bead[] = [];
  const unreadable: Unreadable[] = [];
  let cursor: string | undefined;
  for (let n = 0; ; n++) {
    const r = await ops.listBeads(c, city, cursor === undefined ? { status: "closed", limit: SEED_PAGE } : { status: "closed", limit: SEED_PAGE, cursor });
    page();
    if (!r.ok) return r;
    const work = workOnly(r.value, Infinity);
    unreadable.push(...r.value.unreadable.map((u) => ({ ...u, index: u.index + items.length + unreadable.length })));
    items.push(...work.items);
    cursor = r.value.next_cursor;
    if (items.length >= MAX_CLOSED_RECENT || cursor === undefined || cursor === "" || n + 1 >= SEED_MAX_PAGES || !more()) {
      return ok({ ...r.value, items: items.slice(0, MAX_CLOSED_RECENT), unreadable, hidden: 0, more: items.length > MAX_CLOSED_RECENT || cursor !== undefined });
    }
  }
}
