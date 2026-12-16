// The work board's view-model, pure over one city snapshot:
//   - Ready is gc's ready list in gc's own order, In progress is gc's newest
//     in-progress beads; both are cut to BOARD_LIMIT work beads (sync/workQueries.ts),
//     and a column with more says "N+";
//   - Recently closed lists the closes the store saw in events, newest close
//     (event seq) first, then, under an "earlier (by creation time)"
//     divider, the one-time seed: gc has no close time, so the seed is in
//     creation order. A bead is listed once, at its latest close; one that
//     is back in Ready or In progress (reopened) is not listed as closed. At
//     most MAX_CLOSED_RECENT in all;
//   - infrastructure beads (ops.ts INFRASTRUCTURE_BEAD_TYPES) are hidden in
//     every column and counted (the store keeps them out of every list it
//     builds, and counts the ones it saw);
//   - each column says how old its data is, keeps stale data with the error
//     above it, and lists entries gc sent that cannot be read;
//   - the selected bead's detail: the card's facts at once, the description
//     once the bead fetched by id arrives.
// Every string from gc is cleaned before it reaches the model.

import type { Unreadable } from "../gc/decode.ts";
import { INFRASTRUCTURE_BEAD_TYPES } from "../gc/ops.ts";
import type * as T from "../gc/types.gen.ts";
import { intervalOf } from "../sync/scheduler.ts";
import { freshness, type Freshness } from "../sync/staleness.ts";
import { domainFreshness, type CitySnapshot, type Slot } from "../sync/store.ts";
import { MAX_CLOSED_RECENT, type ScopeError, type WorkList } from "../sync/workQueries.ts";
import { errorText } from "./errorText.ts";
import { regionModel, type RegionModel } from "./region.ts";
import { cleanLine, cleanText } from "./sanitize.ts";

/** The bead fields a card reads. */
type BeadLike = Pick<T.Bead, "id" | "title" | "status" | "issue_type" | "priority" | "assignee" | "labels" | "created_at" | "updated_at" | "is_blocked" | "metadata">;

/** One bead on the board. */
export interface BeadCard {
  id: string;
  title: string;
  /** gc's status in words ("in progress"); "blocked" when gc says the bead is blocked. */
  state: string;
  /** "P2"; null when gc gives none. */
  priority: string | null;
  type: string;
  assignee: string | null;
  labels: string[];
  selected: boolean;
}

/** A recently closed bead. */
export interface ClosedCard extends BeadCard {
  closeReason: string | null;
}

/** A close seen in events. */
export interface RecentCard extends ClosedCard {
  /** The bead.closed event's seq: the close order. */
  seq: number;
}

/** What every column shows besides its cards. */
export interface ColumnBase {
  title: string;
  /** "4", or "50+" for a full page. */
  count: string;
  region: RegionModel;
  /** "nothing ready" once the data is in and the column is empty; null otherwise. */
  empty: string | null;
  /** Entries gc sent that cannot be read, worded. */
  unreadable: string[];
  banners: string[];
}

export interface WorkColumn extends ColumnBase {
  cards: BeadCard[];
}

export interface ClosedColumn extends ColumnBase {
  /** Closes seen in events, newest first. */
  recent: RecentCard[];
  /** The seed, by creation time, below `divider`. */
  earlier: ClosedCard[];
  divider: string;
  /** Some closes were not fetched: the list may be missing some. */
  incomplete: boolean;
}

export interface BoardModel {
  /** The type-filter chip: which bead types are hidden. */
  filter: string;
  /** Infrastructure beads hidden: in what gc's lists sent, and among the closes the store saw. */
  hidden: number;
  ready: WorkColumn;
  inProgress: WorkColumn;
  closed: ClosedColumn;
  /** Every column's unreadable rows, for the diagnostics. */
  unreadable: string[];
  /** Distinct values this version does not know, for the diagnostics. */
  drift: string[];
}

export interface BoardInput {
  snapshot: CitySnapshot;
  now: number;
  /** The bead whose detail is open. */
  selected: string | null;
}

export const EARLIER_DIVIDER = "earlier (by creation time)";

const STATES: Readonly<Record<string, string>> = { open: "open", in_progress: "in progress", blocked: "blocked", closed: "closed" };

/** A bead's status in words; one this version does not know is shown as gc sent it and reported. */
export function beadState(status: string, isBlocked: boolean | undefined): { text: string; unrecognized: string | null } {
  if (isBlocked === true) return { text: "blocked", unrecognized: null };
  const known = STATES[status];
  if (known !== undefined) return { text: known, unrecognized: null };
  const raw = cleanLine(status);
  return { text: raw, unrecognized: `bead status ${raw}` };
}

function optional(v: string | undefined): string | null {
  return v === undefined || v.trim() === "" ? null : cleanLine(v);
}

/** gc keeps a bead's close reason in its metadata (`close_reason`), whoever closed it. */
function closeReasonOf(b: Pick<T.Bead, "metadata">): string | null {
  return optional(b.metadata?.["close_reason"]);
}

/** One line per rig (or the city) whose beads could not be read; the other scopes' beads are still listed. */
function scopeBanners(errors: readonly ScopeError[]): string[] {
  return errors.map((e) => `${cleanLine(e.scope)}: not read (${errorText(e.error)})`);
}

function priorityText(p: number | undefined): string | null {
  return p === undefined ? null : `P${p}`;
}

function unreadableRows(list: readonly Unreadable[]): string[] {
  return list.map((u) => `unreadable bead ${u.id === null ? `(entry ${u.index})` : cleanLine(u.id)}: ${errorText(u.error)}`);
}

/** How current the closed list is: closes arrive by event, so each good event poll confirms it. */
function closedFreshness(s: CitySnapshot, now: number): Freshness {
  return freshness(s.closed.seed, now, { intervalMs: intervalOf("events", s.onScreen) ?? 0, confirmedAt: s.events.error ? null : s.events.polledAt });
}

/** The work board for one snapshot. */
export function boardModel(input: BoardInput): BoardModel {
  const { snapshot: s, now, selected } = input;
  const drift = new Set<string>();
  const hidden = s.closed.hidden + [s.ready, s.inProgress].reduce((n, slot) => n + (slot.value?.hidden ?? 0), 0);

  const card = (b: BeadLike): BeadCard => {
    const state = beadState(b.status, b.is_blocked);
    if (state.unrecognized !== null) drift.add(state.unrecognized);
    return {
      id: cleanLine(b.id),
      title: cleanLine(b.title),
      state: state.text,
      priority: priorityText(b.priority),
      type: cleanLine(b.issue_type),
      assignee: optional(b.assignee),
      labels: b.labels.map(cleanLine),
      selected: b.id === selected,
    };
  };
  const closedCard = (b: BeadLike): ClosedCard => ({ ...card(b), closeReason: closeReasonOf(b) });

  const column = (slot: Slot<WorkList>, title: string, name: string, empty: string, f: Freshness): WorkColumn => {
    const region = regionModel([[name, f]]);
    const cards = (slot.value?.items ?? []).map(card);
    const unreadable = unreadableRows(slot.value?.unreadable ?? []);
    return {
      title,
      count: slot.value?.more ? `${cards.length}+` : `${cards.length}`,
      region,
      empty: region.kind === "ok" && cards.length === 0 && unreadable.length === 0 ? empty : null,
      unreadable,
      banners: scopeBanners(slot.value?.scopeErrors ?? []),
      cards,
    };
  };

  const ready = column(s.ready, "Ready", "ready", "nothing ready", domainFreshness(s, "ready", now));
  const inProgress = column(s.inProgress, "In progress", "in progress", "nothing in progress", domainFreshness(s, "inProgress", now));

  // Recently closed: a bead back in a work column was reopened since.
  const open = new Set<string>();
  for (const b of [...(s.ready.value?.items ?? []), ...(s.inProgress.value?.items ?? [])]) open.add(b.id);
  const latest = new Map<string, { seq: number; bead: T.Bead }>();
  for (const c of s.closed.recent) {
    const cur = latest.get(c.bead.id);
    if (!cur || c.seq > cur.seq) latest.set(c.bead.id, c);
  }
  const recent = [...latest.values()].map((c) => ({ ...c.bead, seq: c.seq }))
    .filter((b) => !open.has(b.id))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_CLOSED_RECENT)
    .map((b): RecentCard => ({ ...closedCard(b), seq: b.seq }));
  const listed = new Set([...latest.keys()]);
  const earlier = (s.closed.seed.value?.items ?? [])
    .filter((b) => !listed.has(b.id) && !open.has(b.id))
    .slice(0, MAX_CLOSED_RECENT - recent.length)
    .map(closedCard);
  const closedRegion = regionModel([["closed", closedFreshness(s, now)]]);
  const closedUnreadable = unreadableRows(s.closed.seed.value?.unreadable ?? []);
  const closed: ClosedColumn = {
    title: "Recently closed",
    count: `${recent.length + earlier.length}`,
    region: closedRegion,
    empty: closedRegion.kind === "ok" && recent.length + earlier.length === 0 && closedUnreadable.length === 0 ? "nothing closed yet" : null,
    unreadable: closedUnreadable,
    banners: [...(s.closed.incomplete ? ["may be incomplete: some closes were not fetched"] : []), ...scopeBanners(s.closed.seed.value?.scopeErrors ?? [])],
    recent,
    earlier,
    divider: EARLIER_DIVIDER,
    incomplete: s.closed.incomplete,
  };

  return {
    filter: `hiding gc bookkeeping beads (${INFRASTRUCTURE_BEAD_TYPES.join(", ")}, order runs, workflow steps)`,
    hidden,
    ready,
    inProgress,
    closed,
    unreadable: [...ready.unreadable, ...inProgress.unreadable, ...closed.unreadable],
    drift: [...drift],
  };
}

/** The selected bead's detail. */
export type BeadDetailModel =
  | { kind: "none" }
  /** Neither on the board nor fetched yet (or the fetch failed): `text` says which. */
  | { kind: "missing"; id: string; text: string }
  | {
    kind: "bead";
    id: string;
    /** gc's id as sent, for matching actions under way (never drawn). */
    ref: string;
    /** gc says it is closed: Reopen is offered instead of Sling and Close. */
    closed: boolean;
    title: string;
    state: string;
    /** [label, value] pairs. */
    facts: [string, string][];
    closeReason: string | null;
    /** Plain text, line breaks kept; null until known or when there is none. */
    description: string | null;
    /** Why there is no description: loading, none, or the fetch's error. */
    descriptionNote: string | null;
    region: RegionModel;
  };

/** The board's own copy of a bead, if it shows it. */
function onBoard(s: CitySnapshot, id: string): BeadLike | undefined {
  for (const list of [s.ready.value, s.inProgress.value]) {
    const hit = list?.items.find((b) => b.id === id);
    if (hit) return hit;
  }
  let newest: { seq: number; bead: T.Bead } | undefined;
  for (const c of s.closed.recent) if (c.bead.id === id && (!newest || c.seq > newest.seq)) newest = c;
  return newest?.bead ?? s.closed.seed.value?.items.find((b) => b.id === id);
}

function detailFacts(b: BeadLike, state: string): [string, string][] {
  const out: [string, string][] = [["status", state]];
  const p = priorityText(b.priority);
  if (p !== null) out.push(["priority", p]);
  out.push(["type", b.issue_type]);
  if (b.assignee !== undefined && b.assignee !== "") out.push(["assignee", b.assignee]);
  if (b.labels.length > 0) out.push(["labels", b.labels.join(", ")]);
  out.push(["created", b.created_at]);
  if (b.updated_at !== undefined) out.push(["updated", b.updated_at]);
  return out.map(([k, v]) => [k, cleanLine(v)]);
}

/** The detail of the selected bead: the board's facts, the description from the bead fetched by id. */
export function beadDetailModel(input: BoardInput): BeadDetailModel {
  const { snapshot: s, now, selected } = input;
  if (selected === null) return { kind: "none" };
  const id = cleanLine(selected);
  const fetched = s.beads.get(selected);
  const card = onBoard(s, selected);
  const full = fetched?.value ?? null;
  const source: BeadLike | null = full ? { ...full, is_blocked: card?.is_blocked } : card ?? null;
  if (source === null) {
    return { kind: "missing", id, text: `bead ${id}: ${fetched?.error ? errorText(fetched.error) : "loading"}` };
  }
  let description: string | null = null;
  let descriptionNote: string | null;
  if (full) {
    const text = full.description === undefined ? "" : cleanText(full.description);
    if (text.trim() === "") descriptionNote = "no description";
    else {
      description = text;
      descriptionNote = null;
    }
  } else {
    descriptionNote = fetched?.error ? `description unavailable: ${errorText(fetched.error)}` : "loading description";
  }
  const state = beadState(source.status, source.is_blocked).text;
  const f: Freshness = fetched
    ? freshness(fetched, now, { intervalMs: intervalOf("events", s.onScreen) ?? 0, confirmedAt: s.events.error ? null : s.events.polledAt })
    : { kind: "never", error: null };
  return {
    kind: "bead",
    id,
    ref: selected,
    closed: source.status === "closed",
    title: cleanLine(source.title),
    state,
    facts: detailFacts(source, state),
    closeReason: closeReasonOf(source),
    description,
    descriptionNote,
    region: regionModel([["bead", f]]),
  };
}
