// What gc's events carry that the mod reads. Event payloads are untyped on the
// envelope (TypedEventStreamEnvelope.payload); the ones the mod uses are
// decoded here with the generated schemas, so a payload that does not match
// the pin is a decode error, never an untyped value flowing on.

import { decodeValue, type DecodeError } from "./decode.ts";
import {
  BeadEventPayloadSchema, RequestFailedPayloadSchema, SessionCreateSucceededPayloadSchema, SessionMessageSucceededPayloadSchema,
  SessionSubmitSucceededPayloadSchema,
} from "./schemas.gen.ts";
import type * as T from "./types.gen.ts";
import { err, ok, type Result } from "../result.ts";
import type { GcError } from "./errors.ts";

/** Event types whose payload is gc's BeadEventPayload: the whole bead after the change. */
const BEAD_PAYLOAD_EVENTS: ReadonlySet<string> = new Set(["bead.created", "bead.updated", "bead.closed", "bead.deleted"]);

/** The bead a bead event carries (decoded); null for an event type that carries none. */
export function eventBead(e: T.TypedEventStreamEnvelope): Result<T.Bead | null, DecodeError> {
  if (!BEAD_PAYLOAD_EVENTS.has(e.type)) return ok(null);
  const r = decodeValue(BeadEventPayloadSchema, e.payload, "get-v0-city-by-city-name-events", `event ${e.seq} ${e.type} payload`);
  return r.ok ? ok(r.value.bead) : r;
}

// ---- the outcome of a 202 request ----------------------------------------------
//
// gc answers a session create, submit or message with 202 and a request id,
// and reports what became of it as an event on the city's event feed: a
// `request.result.session.<op>` event when it succeeded, `request.failed` when
// it did not, each carrying the request id in its payload. There is no read
// by request id, and herdr's fetch cannot stream the feed, so the ledger polls
// the feed's newest events of those two types (outcome.ts).

/** The 202 operations whose outcome arrives as an event. */
export type RequestOperation = "session.create" | "session.submit" | "session.message";

/** The event type that reports success of `op`. */
export const RESULT_EVENT: Readonly<Record<RequestOperation, string>> = {
  "session.create": "request.result.session.create",
  "session.submit": "request.result.session.submit",
  "session.message": "request.result.session.message",
};

/** The event type that reports that a request failed. */
export const FAILED_EVENT = "request.failed";

/** Events asked per type on each outcome poll. */
export const OUTCOME_EVENT_LIMIT = 100;

/** The seq of a 202's `event_cursor`: events at or before it predate the request. */
export function cursorSeq(eventCursor: string): number {
  const n = Number(eventCursor);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** The request id an event's payload carries, if it carries one. */
function requestIdOf(e: T.TypedEventStreamEnvelope): string | null {
  const p = e.payload;
  if (p === null || typeof p !== "object") return null;
  const id = (p as { request_id?: unknown }).request_id;
  return typeof id === "string" ? id : null;
}

/**
 * The event of `type` that reports request `requestId`, among one page of the
 * newest events of that type (newest first), or null. `missed` is set when the
 * page is full and still reaches back past the request's cursor: events newer
 * than the request may have been left out, so "not found" proves nothing.
 */
export function findRequestEvent(
  items: readonly T.TypedEventStreamEnvelope[],
  limit: number,
  type: string,
  requestId: string,
  afterSeq: number,
): { event: T.TypedEventStreamEnvelope | null; missed: boolean } {
  for (const e of items) {
    if (e.seq > afterSeq && e.type === type && requestIdOf(e) === requestId) return { event: e, missed: false };
  }
  return { event: null, missed: items.length >= limit && items.every((e) => e.seq > afterSeq) };
}

const SUCCEEDED_PAYLOAD = {
  "session.create": SessionCreateSucceededPayloadSchema,
  "session.submit": SessionSubmitSucceededPayloadSchema,
  "session.message": SessionMessageSucceededPayloadSchema,
} as const;

function unreadable(e: Extract<GcError, { kind: "decode" }>): string {
  return `succeeded (gc's result could not be read: ${e.issues.join("; ")})`;
}

/** What a request's success event says it did, for the activity log. */
export function succeededDetail(op: RequestOperation, e: T.TypedEventStreamEnvelope): string {
  const where = `event ${e.seq} ${e.type} payload`;
  const operationId = "get-v0-city-by-city-name-events";
  if (op === "session.create") {
    const p = decodeValue(SUCCEEDED_PAYLOAD[op], e.payload, operationId, where);
    if (!p.ok) return unreadable(p.error);
    const alias = p.value.session.alias;
    return `created session ${p.value.session.id}${alias !== undefined && alias !== "" ? ` (${alias})` : ""}`;
  }
  if (op === "session.submit") {
    const p = decodeValue(SUCCEEDED_PAYLOAD[op], e.payload, operationId, where);
    if (!p.ok) return unreadable(p.error);
    return p.value.queued ? "queued: the session gets it when it next runs" : "delivered";
  }
  const p = decodeValue(SUCCEEDED_PAYLOAD[op], e.payload, operationId, where);
  return p.ok ? "accepted by the session" : unreadable(p.error);
}

/** A `request.failed` event as the failure it reports; a payload that cannot be read is a decode error. */
export function failedOutcome(e: T.TypedEventStreamEnvelope): Result<Extract<GcError, { kind: "outcome-failed" }>, DecodeError> {
  const p = decodeValue(RequestFailedPayloadSchema, e.payload, "get-v0-city-by-city-name-events", `event ${e.seq} ${e.type} payload`);
  return p.ok ? ok({ kind: "outcome-failed", requestId: p.value.request_id, operation: p.value.operation, payload: p.value }) : err(p.error);
}
