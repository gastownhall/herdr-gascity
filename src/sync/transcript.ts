// The open session pane's conversation, read from gc's per-session
// transcript (GET …/session/{id}/transcript) while the pane is open and on
// screen.
//
// Polled, not streamed: herdr's fetch reads a whole body under a 30 s total
// timeout, so it cannot read gc's session stream (SSE never ends: the read
// would hold a fetch slot for 30 s and then fail with nothing delivered).
//
// Every poll reads the last compaction segment (`tail=1`) whole: gc's turns
// carry no entry id at v1.5.2, so a read cannot ask only for what is new. A
// session without a log (format "text") is a capture of its terminal, also
// read whole each time.
//
// `tail=1` is bounded only by the log's compaction segments, and a reader that
// marks none (Codex's) answers with the whole log. Past herdr's 8 MiB body cap
// the read fails too-large: the pane then shows gc's bounded peek of the
// terminal (GET …/session/{id}?peek=true&peek_lines=PEEK_LINES) instead, until
// it is reopened.

import { isUnrecognized } from "../gc/decode.ts";
import type { GcError } from "../gc/errors.ts";
import type * as T from "../gc/types.gen.ts";

/** Turns kept per open pane, the newest. */
export const MAX_TURNS = 200;

/** What the pane shows: the newest turns, oldest first. */
export interface Transcript {
  /** "text" also stands for a format this pin does not know: read whole each time. */
  readonly format: "conversation" | "text";
  readonly turns: readonly T.OutputTurn[];
  /** Older turns exist that are not kept (gc said so, or MAX_TURNS dropped some). */
  readonly olderHidden: boolean;
  /** The conversation was over herdr's body cap: this is the terminal's last PEEK_LINES lines (gc's peek). */
  readonly bounded: boolean;
}

/** Lines of the bounded peek shown when the conversation is too large to read. */
export const PEEK_LINES = 40;

/** The bounded peek, shown as a terminal capture. */
export function peekTranscript(r: T.SessionResponse): Transcript {
  const text = r.last_output ?? "";
  return { format: "text", turns: text === "" ? [] : [{ role: "output", text }], olderHidden: false, bounded: true };
}

/** A read too large for herdr's fetch to take. */
export function tooLarge(e: GcError): boolean {
  return e.kind === "too-large" && e.direction === "response";
}

/** What the pane shows for an answer: its newest MAX_TURNS turns. */
export function transcriptOf(r: T.SessionTranscriptGetResponse): Transcript {
  const format = isUnrecognized(r.format) ? "text" : r.format;
  const olderHidden = r.pagination?.has_older_messages === true;
  if (r.turns.length <= MAX_TURNS) return { format, turns: r.turns, olderHidden, bounded: false };
  return { format, turns: r.turns.slice(r.turns.length - MAX_TURNS), olderHidden: true, bounded: false };
}
