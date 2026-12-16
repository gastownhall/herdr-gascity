// The open session pane's transcript: how an answer becomes what the pane
// keeps (gc v1.5.2's turns carry no id, so every read is the whole tail), and
// the bounded fallback for a conversation too large for herdr's fetch.

import { describe, expect, test } from "bun:test";
import type * as T from "../../../src/gc/types.gen.ts";
import { MAX_TURNS, peekTranscript, tooLarge, transcriptOf } from "../../../src/sync/transcript.ts";

function turn(text: string, role = "assistant"): T.OutputTurn {
  return { role, text };
}

function conversation(turns: T.OutputTurn[], hasOlder = false): T.SessionTranscriptGetResponse {
  return { id: "s-1", format: "conversation", turns, pagination: { has_older_messages: hasOlder } };
}

describe("transcriptOf", () => {
  test("a conversation keeps its turns and gc's word on older ones", () => {
    expect(transcriptOf(conversation([turn("hi", "user"), turn("hello")], true)))
      .toEqual({ format: "conversation", turns: [turn("hi", "user"), turn("hello")], olderHidden: true, bounded: false });
    expect(transcriptOf(conversation([])).olderHidden).toBe(false);
  });

  test("a terminal capture (format text) is one output turn", () => {
    const t = transcriptOf({ id: "s-1", format: "text", turns: [turn("CANARY READY", "output")] });
    expect(t).toEqual({ format: "text", turns: [turn("CANARY READY", "output")], olderHidden: false, bounded: false });
  });

  test(`at most ${MAX_TURNS} turns are kept, the newest; dropping some says older turns are hidden`, () => {
    const many = Array.from({ length: MAX_TURNS + 5 }, (_, i) => turn(`turn ${i}`));
    const t = transcriptOf(conversation(many));
    expect(t.turns).toHaveLength(MAX_TURNS);
    expect(t.turns[0]?.text).toBe("turn 5");
    expect(t.olderHidden).toBe(true);
  });

  test("a format this pin does not know is kept as text", () => {
    expect(transcriptOf({ id: "s-1", format: { kind: "unrecognized", raw: "future" }, turns: [turn("y")] }).format).toBe("text");
  });
});

describe("the bounded fallback", () => {
  const session = { id: "s-1", template: "worker", state: "active", running: true } as T.SessionResponse;

  test("gc's peek becomes one output turn, marked bounded", () => {
    expect(peekTranscript({ ...session, last_output: "$ make\nok" })).toEqual({ format: "text", turns: [turn("$ make\nok", "output")], olderHidden: false, bounded: true });
  });

  test("a peek without output (a provider with no terminal) has no turns", () => {
    expect(peekTranscript(session)).toEqual({ format: "text", turns: [], olderHidden: false, bounded: true });
  });

  test("only a response over herdr's cap falls back; a request over it is our bug", () => {
    expect(tooLarge({ kind: "too-large", url: "http://127.0.0.1:8372/x", direction: "response", limitBytes: 8388608 })).toBe(true);
    expect(tooLarge({ kind: "too-large", url: "http://127.0.0.1:8372/x", direction: "request", limitBytes: 8388608 })).toBe(false);
  });
});
