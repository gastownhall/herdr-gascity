// The status chip's precedence: a pending prompt (needs you) > a lifecycle
// state that is not "active" > the state of the agent the session belongs to
// > transcript activity > unknown. gc leaves `activity` out when it does not
// know, so an absent one is unknown, never idle.

import { describe, expect, test } from "bun:test";
import type { AgentResponse } from "../../../src/gc/types.gen.ts";
import { agentStatus, mostUrgent, ownerOf, sessionStatus, urgency, type StatusInput } from "../../../src/vm/status.ts";

const session = (extra: Partial<StatusInput> = {}): StatusInput => ({ state: "active", running: true, ...extra });
const agent = (extra: Partial<AgentResponse> = {}): AgentResponse => ({ name: "a", state: "idle", suspended: false, running: true, available: true, ...extra });

describe("sessionStatus", () => {
  test("pending wins over everything, with its kind", () => {
    const s = sessionStatus(session({ state: "suspended" }), { kind: "permission", requestId: "r-1" }, agent({ state: "working" }));
    expect(s).toMatchObject({ kind: "needs-you", label: "needs you (permission)", source: "pending" });
  });

  test("the owning agent's state is shown as itself; waiting is shown as waiting but ranks as idle", () => {
    for (const state of ["working", "idle", "blocked", "error"] as const) {
      expect(sessionStatus(session(), null, agent({ state }))).toEqual({ kind: state, label: state, source: "agent", detail: null, unrecognized: null });
    }
    expect(sessionStatus(session(), null, agent({ state: "waiting" }))).toMatchObject({ kind: "idle", label: "waiting", source: "agent" });
  });

  test("an agent state this version does not know is unknown (raw), and flagged for diagnostics", () => {
    expect(sessionStatus(session(), null, agent({ state: "thinking" })))
      .toEqual({ kind: "unknown", label: "unknown (thinking)", source: "agent", detail: null, unrecognized: "agent state thinking" });
  });

  test("an owner that is not running does not speak for the session: the transcript's activity is used, marked as such", () => {
    expect(sessionStatus(session({ activity: "in-turn" }), null, agent({ running: false, state: "stopped" })))
      .toMatchObject({ kind: "working", label: "working (transcript)", source: "transcript" });
    expect(sessionStatus(session({ activity: "in-turn" }), null)).toMatchObject({ kind: "working", label: "working (transcript)", source: "transcript" });
    expect(sessionStatus(session({ activity: "idle" }), null)).toMatchObject({ kind: "idle", label: "idle (transcript)", source: "transcript" });
    expect(sessionStatus(session({ activity: "napping" }), null))
      .toMatchObject({ kind: "unknown", label: "unknown (napping)", unrecognized: "activity napping" });
  });

  test("with neither, the status is unknown, never idle", () => {
    expect(sessionStatus(session(), null)).toEqual({ kind: "unknown", label: "unknown", source: "none", detail: null, unrecognized: null });
  });

  test("a lifecycle state other than active is the primary chip, with gc's reason", () => {
    const cases: [string, string][] = [
      ["suspended", "suspended"], ["quarantined", "quarantined"], ["stopped", "stopped"], ["draining", "draining"], ["asleep", "asleep"],
      ["creating", "starting"], ["closing", "closing"], ["archived", "archived"],
    ];
    for (const [state, label] of cases) {
      expect(sessionStatus(session({ state, running: false, reason: "idle timeout" }), null, agent({ state: "working" })))
        .toEqual({ kind: "lifecycle", label, source: "lifecycle", detail: "idle timeout", unrecognized: null });
    }
    expect(sessionStatus(session({ state: "hibernating" }), null)).toMatchObject({ kind: "lifecycle", label: "hibernating", unrecognized: "state hibernating" });
  });

  test("gc-supplied text is cleaned", () => {
    expect(sessionStatus(session({ state: "asleep", reason: "bye\u001b[2J\u0007" }), null).detail).toBe("bye");
    expect(sessionStatus(session(), { kind: "perm\u0000ission", requestId: "r" }).label).toBe("needs you (permission)");
  });
});

describe("ownerOf: the agent a session belongs to", () => {
  const pool = agent({ name: "claude-gc-wisp-ab12", pool: "claude", session: { name: "s-gc-7", last_activity: "t", attached: false } as never });
  const configured = agent({ name: "frontend/builder" });
  const owner = ownerOf([pool, configured]);

  test("a pool instance is found by its session's name, a configured agent by the session's template", () => {
    expect(owner({ template: "claude", session_name: "s-gc-7" })).toBe(pool);
    expect(owner({ template: "frontend/builder", session_name: "s-gc-9" })).toBe(configured);
  });

  test("the session name wins over the template; a session no agent claims has no owner", () => {
    expect(owner({ template: "frontend/builder", session_name: "s-gc-7" })).toBe(pool);
    expect(owner({ template: "nobody", session_name: "s-gc-1" })).toBeUndefined();
  });
});

describe("agentStatus (an agent without sessions)", () => {
  test("suspended and not running are lifecycle states", () => {
    expect(agentStatus(agent({ suspended: true }))).toMatchObject({ kind: "lifecycle", label: "suspended" });
    expect(agentStatus(agent({ running: false, state: "stopped" }))).toMatchObject({ kind: "lifecycle", label: "stopped" });
    expect(agentStatus(agent({ running: false, state: "asleep" }))).toMatchObject({ kind: "lifecycle", label: "asleep" });
    expect(agentStatus(agent({ running: false, state: "idle" }))).toMatchObject({ kind: "lifecycle", label: "not running" });
  });

  test("a running agent shows gc's state; unavailable reasons are kept", () => {
    expect(agentStatus(agent({ state: "working" }))).toMatchObject({ kind: "working", source: "agent" });
    expect(agentStatus(agent({ state: "idle" }))).toMatchObject({ kind: "idle" });
    expect(agentStatus(agent({ available: false, unavailable_reason: "pool full" }))).toMatchObject({ kind: "idle", detail: "unavailable: pool full" });
  });
});

describe("roll-up", () => {
  test("most urgent: needs you > blocked > error > working > idle > unknown > lifecycle", () => {
    const order: string[] = ["needs-you", "blocked", "error", "working", "idle", "unknown", "lifecycle"];
    const all = [
      sessionStatus(session({ state: "asleep" }), null),
      sessionStatus(session(), null),
      sessionStatus(session(), null, agent({ state: "idle" })),
      sessionStatus(session(), null, agent({ state: "working" })),
      sessionStatus(session(), null, agent({ state: "error" })),
      sessionStatus(session(), null, agent({ state: "blocked" })),
      sessionStatus(session(), { kind: "question", requestId: "r" }),
    ];
    expect([...all].sort((a, b) => urgency(a) - urgency(b)).map((s): string => s.kind)).toEqual(order);
    expect(mostUrgent(all)?.kind).toBe("needs-you");
    expect(mostUrgent([])).toBeNull();
  });
});
