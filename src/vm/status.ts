// The status chip of a session or agent, a pure function of gc's data.
// Precedence, most specific first:
//   1. a pending interaction (from the city's /pending list) → needs you;
//   2. a lifecycle state other than "active" (suspended, asleep, …) → that
//      state with gc's reason: a session that is not live is not working;
//   3. the state of the agent the session belongs to (gc derives it from the
//      session's turn and its active bead: working, waiting, idle, blocked,
//      error), when the session has an agent;
//   4. no agent → the transcript's activity ("in-turn" → working, "idle" →
//      idle), marked "(transcript)";
//   5. neither → unknown: gc leaves `activity` out when it does not know.
// A roll-up (agent row, rig) takes the most urgent child, as herdr's own
// agent roll-up does (blocked > working > idle).
// Values this pin does not know are shown raw and flagged (`unrecognized`)
// for the diagnostics, never dropped.

import { isUnrecognized, type Drift } from "../gc/decode.ts";
import type { AgentResponse, SessionResponse } from "../gc/types.gen.ts";
import { cleanLine } from "./sanitize.ts";

export type StatusKind = "needs-you" | "blocked" | "error" | "working" | "idle" | "unknown" | "lifecycle";

/** A status chip. */
export interface Status {
  kind: StatusKind;
  /** The chip's text. */
  label: string;
  /** Which of gc's fields decided it. */
  source: "pending" | "lifecycle" | "agent" | "transcript" | "none";
  /** Progress, app, gc's reason; null when there is nothing to add. */
  detail: string | null;
  /** A value this pin does not know ("<field> <raw>"), for the diagnostics. */
  unrecognized: string | null;
}

/** The session fields the status reads. */
export type StatusInput = Pick<SessionResponse, "state" | "running" | "reason" | "activity">;

/** A pending interaction from the city's /pending list. */
export interface PendingMark {
  kind: string;
  requestId: string;
}

/** Lifecycle states shown as the primary chip, with their label; "active" is not one. */
const LIFECYCLE: Readonly<Record<string, string>> = {
  suspended: "suspended",
  quarantined: "quarantined",
  stopped: "stopped",
  draining: "draining",
  asleep: "asleep",
  creating: "starting",
  closing: "closing",
  archived: "archived",
};

const ACTIVE = "active";

const URGENCY: Readonly<Record<StatusKind, number>> = {
  "needs-you": 0, blocked: 1, error: 2, working: 3, idle: 4, unknown: 5, lifecycle: 6,
};

function status(kind: StatusKind, label: string, source: Status["source"], detail: string | null = null, unrecognized: string | null = null): Status {
  return { kind, label: cleanLine(label), source, detail: detail === null ? null : cleanLine(detail), unrecognized: unrecognized === null ? null : cleanLine(unrecognized) };
}

/**
 * What gc says a running agent is doing. "waiting" is gc's word for an agent
 * with an active bead and no recent activity: shown as itself, ranked as idle.
 */
function fromAgentState(a: Pick<AgentResponse, "state">, detail: string | null): Status {
  switch (a.state) {
    case "working":
    case "idle":
    case "blocked":
    case "error":
      return status(a.state, a.state, "agent", detail);
    case "waiting":
      return status("idle", "waiting", "agent", detail);
    default:
      return status("unknown", `unknown (${a.state})`, "agent", detail, `agent state ${a.state}`);
  }
}

function fromActivity(activity: string | undefined, detail: string | null): Status {
  if (activity === "in-turn") return status("working", "working (transcript)", "transcript", detail);
  if (activity === "idle") return status("idle", "idle (transcript)", "transcript", detail);
  if (activity !== undefined && activity !== "") return status("unknown", `unknown (${activity})`, "transcript", detail, `activity ${activity}`);
  return status("unknown", "unknown", "none", detail);
}

/** A session's chip; `pending` from the city's /pending list, `owner` the agent the session belongs to, if gc lists one. */
export function sessionStatus(s: StatusInput, pending: PendingMark | null, owner?: Pick<AgentResponse, "state" | "running">): Status {
  if (pending !== null) return status("needs-you", `needs you (${pending.kind})`, "pending");
  if (s.state !== ACTIVE) {
    const known = LIFECYCLE[s.state];
    return status("lifecycle", known ?? s.state, "lifecycle", s.reason ?? null, known === undefined ? `state ${s.state}` : null);
  }
  if (owner?.running) return fromAgentState(owner, null);
  return fromActivity(s.activity, null);
}

/** The chip of an agent that has no sessions listed. */
export function agentStatus(a: AgentResponse): Status {
  if (a.suspended) return status("lifecycle", "suspended", "lifecycle", a.unavailable_reason ?? null);
  if (!a.running) return status("lifecycle", LIFECYCLE[a.state] ?? "not running", "lifecycle", a.unavailable_reason ?? null);
  const unavailable = !a.available ? `unavailable${a.unavailable_reason ? `: ${a.unavailable_reason}` : ""}` : null;
  return fromAgentState(a, unavailable);
}

/** Lower is more urgent. */
export function urgency(s: Status): number {
  return URGENCY[s.kind];
}

/** The most urgent status (the first on a tie), or null for none. */
export function mostUrgent(list: readonly Status[]): Status | null {
  let best: Status | null = null;
  for (const s of list) if (best === null || urgency(s) < urgency(best)) best = s;
  return best;
}

/**
 * Finds the agent a session belongs to. A pool agent's instance is named
 * after its session (gc lists `claude-gc-wisp-ab12`, whose session name is the
 * session's), a configured agent after the session's template.
 */
export function ownerOf(agents: readonly AgentResponse[]): (s: Pick<SessionResponse, "template" | "session_name">) => AgentResponse | undefined {
  const byName = new Map<string, AgentResponse>();
  const bySession = new Map<string, AgentResponse>();
  for (const a of agents) {
    byName.set(a.name, a);
    if (a.session !== undefined) bySession.set(a.session.name, a);
  }
  return (s) => bySession.get(s.session_name) ?? byName.get(s.template);
}
