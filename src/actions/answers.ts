// How the answers of gc's synchronous action endpoints read in the activity
// log: gc's status word, plus what gc adds (a rig action's stopped and failed
// sessions).

import { cursorSeq, type RequestOperation } from "../gc/events.ts";
import type * as T from "../gc/types.gen.ts";

/** "gc: ok". */
export function statusDetail(body: { status: string }): string {
  return `gc: ${body.status}`;
}

/** A rig action's answer, with the sessions it stopped and the ones it could not. */
export function rigDetail(body: T.RigActionBody): string {
  const parts = [`gc: ${body.status}`];
  if (body.killed.length > 0) parts.push(`stopped ${body.killed.join(", ")}`);
  if (body.failed.length > 0) parts.push(`failed ${body.failed.join(", ")}`);
  return parts.join("; ");
}

/** A 202 answer with a request to follow on the event feed. */
export function accepted(body: T.AsyncAcceptedBody, operation: RequestOperation) {
  return { kind: "accepted" as const, requestId: body.request_id, afterSeq: cursorSeq(body.event_cursor), operation };
}
