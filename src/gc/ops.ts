// One typed function per gc operation the mod uses: the
// "used surface". Each one is a single client call; none retries. Mutations
// whose pinned spec declares Idempotency-Key (at v1.5.2 only bead create) take
// the action's key, which a manual retry reuses.
//
// List responses come back as `Listed`: readable `items`, `unreadable`
// elements (item-level decode errors), and gc's `partial`/`partial_errors`.
// gc declares list fields as ["array","null"] for Go nil slices, so null
// decodes to [] (src/gc/decode.ts).

import type { GcClient } from "./client.ts";
import type { OperationTypes } from "./operations.gen.ts";
import type * as T from "./types.gen.ts";

type Query<Op extends keyof OperationTypes> = OperationTypes[Op]["query"];

/**
 * Beads the work board hides: gc's own bookkeeping, not work. gc's bead lists
 * have no server-side "work items only" filter, so the board applies this
 * rule itself (sync/workQueries.ts, sync/closedList.ts), on fields gc sets
 * (checked against a live v1.5.2 city, never on titles):
 *   - issue_type `session`, `message` (session and mail beads are never claimed
 *     as work), `molecule`, `gate`;
 *   - label `order-tracking` or `order-run:<name>`: the record of an order's run;
 *   - metadata `gc.step_ref`: a step of a workflow (formula) the dispatcher walks
 *     ("Read assignment, implement, verify, commit, and close", "Close drain
 *     step and signal completion", "Finalize workflow");
 *   - metadata `gc.kind`: a workflow container or control bead ("mol-do-work",
 *     kind `workflow`, `workflow-finalize`, ...);
 *   - metadata `gc.synthetic`: the "input convoy for <bead>" gc makes around a
 *     slung bead.
 * What stays is the task bead a person or an agent created and gc routed.
 */
export const INFRASTRUCTURE_BEAD_TYPES: readonly string[] = ["session", "message", "molecule", "gate"];

/** Is this bead gc bookkeeping (see INFRASTRUCTURE_BEAD_TYPES)? */
export function isInfrastructure(b: Pick<T.Bead, "issue_type" | "labels" | "metadata">): boolean {
  if (INFRASTRUCTURE_BEAD_TYPES.includes(b.issue_type)) return true;
  if (b.labels.some((l) => l === "order-tracking" || l.startsWith("order-run:"))) return true;
  const m = b.metadata;
  return m !== undefined && (m["gc.step_ref"] !== undefined || m["gc.kind"] !== undefined || m["gc.synthetic"] !== undefined);
}

// ---- reads ------------------------------------------------------------------

/** GET /health: liveness, version and build id. */
export function getHealth(c: GcClient) {
  return c.call("get-health", { path: {} });
}

/** GET /v0/cities: every city the supervisor manages, with running/status. */
export function listCities(c: GcClient) {
  return c.call("get-v0-cities", { path: {} });
}

/** GET a city's rigs. */
export function listRigs(c: GcClient, city: string) {
  return c.call("get-v0-city-by-city-name-rigs", { path: { cityName: city } });
}

/** GET a city's agents. */
export function listAgents(c: GcClient, city: string) {
  return c.call("get-v0-city-by-city-name-agents", { path: { cityName: city } });
}

/** GET one page of a city's sessions (keyset-paginated: follow `next_cursor`). */
export function listSessions(
  c: GcClient,
  city: string,
  query: Pick<Query<"get-v0-city-by-city-name-sessions">, "limit" | "cursor" | "state" | "template">,
) {
  return c.call("get-v0-city-by-city-name-sessions", { path: { cityName: city }, query });
}

/** GET one session; `peek` adds its last output (bounded by `peek_lines`). */
export function getSession(
  c: GcClient,
  city: string,
  id: string,
  query: Pick<Query<"get-v0-city-by-city-name-session-by-id">, "peek" | "peek_lines"> = {},
) {
  return c.call("get-v0-city-by-city-name-session-by-id", { path: { cityName: city, id }, query });
}

/**
 * GET a session's conversation (format "conversation", from its session log)
 * or, for a session without one, a capture of its terminal (format "text":
 * one "output" turn). `tail` is a number of compaction segments (omitted:
 * the endpoint's default, usually the last one).
 */
export function getSessionTranscript(
  c: GcClient,
  city: string,
  id: string,
  query: Pick<Query<"get-v0-city-by-city-name-session-by-id-transcript">, "tail">,
) {
  return c.call("get-v0-city-by-city-name-session-by-id-transcript", { path: { cityName: city, id }, query });
}

/** GET every pending interaction in a city. */
export function listPending(c: GcClient, city: string) {
  return c.call("get-v0-city-by-city-name-pending", { path: { cityName: city } });
}

/** GET one session's pending prompt and its options. */
export function getSessionPending(c: GcClient, city: string, id: string) {
  return c.call("get-v0-city-by-city-name-session-by-id-pending", { path: { cityName: city, id } });
}

/** GET every ready bead, in gc's ready order. gc takes no filter, limit or cursor here. */
export function listReadyBeads(c: GcClient, city: string) {
  return c.call("get-v0-city-by-city-name-beads-ready", { path: { cityName: city } });
}

/**
 * GET one page of a city's beads (every rig's), newest created first, closed
 * ones only with `status: "closed"`; follow `next_cursor`.
 */
export function listBeads(
  c: GcClient,
  city: string,
  query: Pick<Query<"get-v0-city-by-city-name-beads">, "limit" | "cursor" | "status" | "rig">,
) {
  return c.call("get-v0-city-by-city-name-beads", { path: { cityName: city }, query });
}

/** GET one bead. */
export function getBead(c: GcClient, city: string, id: string) {
  return c.call("get-v0-city-by-city-name-bead-by-id", { path: { cityName: city, id } });
}

/**
 * GET the newest events (of one `type`, when given), newest first. Never
 * blocking: without `index` gc answers at once, so `index` and `wait` are not
 * accepted. The body's `total` is the event cursor (herdr's fetch cannot see
 * X-GC-Index).
 */
export function pollEvents(c: GcClient, city: string, query: { limit: number; type?: string }) {
  return c.call("get-v0-city-by-city-name-events", { path: { cityName: city }, query: query.type === undefined ? { limit: query.limit } : { limit: query.limit, type: query.type } });
}

// ---- session mutations ------------------------------------------------------

/** POST a new session (202; its outcome arrives as an event, gc/events.ts). */
export function createSession(c: GcClient, city: string, body: T.SessionCreateBody) {
  return c.call("create-session", { path: { cityName: city }, body });
}

/** POST input to a session (202). */
export function submitSession(c: GcClient, city: string, id: string, body: T.SessionSubmitInputBody) {
  return c.call("submit-session", { path: { cityName: city, id }, body });
}

/** POST a message to a session (202). */
export function sendSessionMessage(c: GcClient, city: string, id: string, body: T.SessionMessageInputBody) {
  return c.call("send-session-message", { path: { cityName: city, id }, body });
}

/** POST an answer to a session's pending prompt; `action` is one of the prompt's options. */
export function respondSession(c: GcClient, city: string, id: string, body: T.SessionRespondInputBody) {
  return c.call("respond-session", { path: { cityName: city, id }, body });
}

/** POST wake: the controller starts the session's runtime. */
export function wakeSession(c: GcClient, city: string, id: string) {
  return c.call("post-v0-city-by-city-name-session-by-id-wake", { path: { cityName: city, id } });
}

/** POST suspend. */
export function suspendSession(c: GcClient, city: string, id: string) {
  return c.call("post-v0-city-by-city-name-session-by-id-suspend", { path: { cityName: city, id } });
}

/** POST stop: ends the current turn. */
export function stopSession(c: GcClient, city: string, id: string) {
  return c.call("post-v0-city-by-city-name-session-by-id-stop", { path: { cityName: city, id } });
}

/** POST close. */
export function closeSession(
  c: GcClient,
  city: string,
  id: string,
  query: Query<"post-v0-city-by-city-name-session-by-id-close"> = {},
) {
  return c.call("post-v0-city-by-city-name-session-by-id-close", { path: { cityName: city, id }, query });
}

/** POST kill. */
export function killSession(
  c: GcClient,
  city: string,
  id: string,
  query: Query<"post-v0-city-by-city-name-session-by-id-kill"> = {},
) {
  return c.call("post-v0-city-by-city-name-session-by-id-kill", { path: { cityName: city, id }, query });
}

// ---- agent and rig mutations ------------------------------------------------

/**
 * POST suspend/resume an agent by its qualified name: "worker" (city-scoped)
 * or "<rig>/<name>" (rig-scoped, gc's /agent/{dir}/{base} route).
 */
export function agentAction(c: GcClient, city: string, agent: string, action: "suspend" | "resume") {
  const slash = agent.lastIndexOf("/");
  if (slash < 0) {
    return c.call("post-v0-city-by-city-name-agent-by-base-by-action", { path: { cityName: city, base: agent, action } });
  }
  return c.call("post-v0-city-by-city-name-agent-by-dir-by-base-by-action", {
    path: { cityName: city, dir: agent.slice(0, slash), base: agent.slice(slash + 1), action },
  });
}

/** POST suspend/resume/restart a rig. */
export function rigAction(c: GcClient, city: string, rig: string, action: "suspend" | "resume" | "restart") {
  return c.call("post-v0-city-by-city-name-rig-by-name-by-action", { path: { cityName: city, name: rig, action } });
}

// ---- work mutations ---------------------------------------------------------

/** POST sling: route a bead to an agent. gc declares no Idempotency-Key here, so a retry may route twice. */
export function sling(c: GcClient, city: string, body: T.SlingInputBody) {
  return c.call("post-v0-city-by-city-name-sling", { path: { cityName: city }, body });
}

/** POST a new bead. */
export function createBead(c: GcClient, city: string, body: T.BeadCreateInputBody, idempotencyKey: string) {
  return c.call("create-bead", { path: { cityName: city }, body, idempotencyKey });
}

/** POST close a bead. gc takes no reason here. */
export function closeBead(c: GcClient, city: string, id: string) {
  return c.call("post-v0-city-by-city-name-bead-by-id-close", { path: { cityName: city, id } });
}

/** POST reopen a bead. */
export function reopenBead(c: GcClient, city: string, id: string) {
  return c.call("post-v0-city-by-city-name-bead-by-id-reopen", { path: { cityName: city, id } });
}
