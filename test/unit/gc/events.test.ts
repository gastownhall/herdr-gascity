// Decoding what gc's bead events carry: the whole bead, for the closed list.

import { describe, expect, test } from "bun:test";
import { cursorSeq, eventBead, failedOutcome, findRequestEvent, succeededDetail } from "../../../src/gc/events.ts";

describe("eventBead: the bead a bead event carries", () => {
  const bead = { id: "fe-1", title: "T", status: "open", issue_type: "task", labels: null, created_at: "t" };
  const ev = (type: string, payload: unknown) => ({ seq: 1, type, ts: "t", actor: "a", subject: "fe-1", payload });

  test("bead.created/updated/closed/deleted carry gc's BeadEventPayload: the bead is decoded", () => {
    for (const type of ["bead.created", "bead.updated", "bead.closed", "bead.deleted"]) {
      expect(eventBead(ev(type, { bead }))).toEqual({ ok: true, value: { ...bead, labels: [] } });
    }
  });

  test("other event types carry no bead: null, not an error", () => {
    expect(eventBead(ev("bead.dead_assignee_reopened", { bead }))).toEqual({ ok: true, value: null });
    expect(eventBead(ev("session.woke", {}))).toEqual({ ok: true, value: null });
  });

  test("a payload that does not decode is a decode error naming the event", () => {
    const r = eventBead(ev("bead.updated", { bead: { id: "fe-1" } }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatchObject({ kind: "decode", operationId: "get-v0-city-by-city-name-events" });
      expect(r.error.path.startsWith("event 1 bead.updated payload")).toBe(true);
    }
  });
});

describe("a 202 request's outcome, read from the event feed", () => {
  const ev = (seq: number, type: string, payload: unknown) => ({ seq, type, ts: "t", actor: "api", subject: "s", payload });
  const failed = (seq: number, id: string) =>
    ev(seq, "request.failed", { request_id: id, operation: "session.create", error_code: "create_failed", error_message: "session alias already exists" });

  test("cursorSeq reads the 202's cursor; anything unreadable is 0 (every event counts)", () => {
    expect(cursorSeq("203")).toBe(203);
    expect([cursorSeq(""), cursorSeq("x"), cursorSeq("-4"), cursorSeq("1.5")]).toEqual([0, 0, 0, 0]);
  });

  test("the event is the one of the type that carries the request id and is newer than the cursor", () => {
    const items = [failed(9, "req-b"), failed(7, "req-a"), failed(3, "req-a"), ev(8, "request.result.session.create", { request_id: "req-a" })];
    expect(findRequestEvent(items, 100, "request.failed", "req-a", 5)).toEqual({ event: items[1]!, missed: false });
    expect(findRequestEvent(items, 100, "request.failed", "req-a", 7)).toEqual({ event: null, missed: false });
    expect(findRequestEvent(items, 100, "request.failed", "req-c", 0)).toEqual({ event: null, missed: false });
  });

  test("a full page that never reaches back to the cursor may have left the event out: missed", () => {
    const page = [failed(30, "x"), failed(29, "y"), failed(28, "z")];
    expect(findRequestEvent(page, 3, "request.failed", "req-a", 10)).toEqual({ event: null, missed: true });
    // the page reaches an event at or before the cursor: everything newer is on it
    expect(findRequestEvent([...page.slice(0, 2), failed(10, "z")], 3, "request.failed", "req-a", 10)).toEqual({ event: null, missed: false });
    // an event with no payload cannot match, and is not an error
    expect(findRequestEvent([ev(20, "request.failed", null)], 100, "request.failed", "req-a", 0).event).toBeNull();
  });

  test("a request.failed payload decodes to outcome-failed; one that does not is a decode error", () => {
    expect(failedOutcome(failed(7, "req-a"))).toEqual({
      ok: true,
      value: {
        kind: "outcome-failed", requestId: "req-a", operation: "session.create",
        payload: { request_id: "req-a", operation: "session.create", error_code: "create_failed", error_message: "session alias already exists" },
      },
    });
    const bad = failedOutcome(ev(7, "request.failed", { request_id: "req-a" }));
    expect(bad.ok ? null : bad.error).toMatchObject({ kind: "decode", path: "event 7 request.failed payload.operation" });
  });

  test("the success detail says what gc did; a result it cannot read is still a success", () => {
    const session = { id: "sc-1", alias: "w1", template: "worker", session_name: "s", title: "t", provider: "sh", state: "active", running: true, attached: false, created_at: "t" };
    expect(succeededDetail("session.create", ev(4, "request.result.session.create", { request_id: "r", session }))).toBe("created session sc-1 (w1)");
    expect(succeededDetail("session.submit", ev(4, "request.result.session.submit", { request_id: "r", session_id: "sc-1", queued: true, intent: "default" })))
      .toBe("queued: the session gets it when it next runs");
    expect(succeededDetail("session.submit", ev(4, "request.result.session.submit", { request_id: "r", session_id: "sc-1", queued: false, intent: "default" }))).toBe("delivered");
    expect(succeededDetail("session.message", ev(4, "request.result.session.message", { request_id: "r", session_id: "sc-1" }))).toBe("accepted by the session");
    expect(succeededDetail("session.message", ev(4, "request.result.session.message", { request_id: "r" }))).toMatch(/^succeeded \(gc's result could not be read: /);
  });
});
