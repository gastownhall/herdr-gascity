// The gc client against herdr-app's constrained fetch:
// options {method, headers, body} only; the response has status/ok/url/text()
// and no headers; a fixed 30 s timeout and an 8 MiB cap surface as rejected
// promises with herdr's own messages (gpui-kit shell fetch.rs).

import { describe, expect, test } from "bun:test";
import {
  HERDR_FETCH_MAX_BODY_BYTES, HERDR_FETCH_TIMEOUT_MS, X_GC_REQUEST, createGcClient,
  type GcClient, type HostFetch, type HostRequest,
} from "../../../src/gc/client.ts";
import type { OutcomeUnknownCause } from "../../../src/gc/errors.ts";
import { MOD_VERSION } from "../../../src/version.ts";

interface Call {
  url: string;
  init: HostRequest;
}

type Reply = { status: number; body: string; finalUrl?: string } | { throws: unknown } | { rejects: unknown; afterMs?: number };

/** A herdr-shaped fetch that records calls and plays scripted replies, with a fake clock. */
function fakeHost(replies: Reply[]) {
  const calls: Call[] = [];
  let clock = 1_000_000;
  const fetch: HostFetch = (url, init) => {
    calls.push({ url, init });
    const r = replies.shift();
    if (!r) throw new Error("unexpected fetch");
    if ("throws" in r) throw r.throws;
    if ("rejects" in r) {
      clock += r.afterMs ?? 5;
      return Promise.reject(r.rejects);
    }
    clock += 5;
    return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, url: r.finalUrl ?? url, text: () => Promise.resolve(r.body) });
  };
  return { calls, fetch, now: () => clock };
}

function client(replies: Reply[]): { c: GcClient; calls: Call[] } {
  const host = fakeHost(replies);
  const made = createGcClient({ baseUrl: "http://127.0.0.1:8372", fetch: host.fetch, now: host.now });
  if (!made.ok) throw new Error("client");
  return { c: made.value, calls: host.calls };
}

const json = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });
const OK = json(200, { status: "ok", id: "s-1" });
const SESSION = {
  id: "s-1", template: "worker", session_name: "s-s-1", title: "t", provider: "sh", state: "active",
  running: true, attached: false, created_at: "2026-11-09T00:00:00Z",
};

describe("loopback only", () => {
  const host = fakeHost([]);
  const make = (baseUrl: string) => createGcClient({ baseUrl, fetch: host.fetch });

  test("accepts loopback literals with a port, with or without a trailing slash", () => {
    for (const url of ["http://127.0.0.1:8372", "http://localhost:9443/", "http://[::1]:8372"]) {
      const r = make(url);
      expect(r.ok).toBe(true);
      expect(r.ok && r.value.baseUrl).toBe(url.replace(/\/$/, ""));
    }
  });

  test("refuses anything else with not-loopback", () => {
    for (const url of [
      "http://10.0.0.5:8372", "http://cherry.tail.ts.net:8444", "https://gascity.com", "http://127.0.0.1.evil.com:80",
      "http://127.0.0.2:8372", "http://user@127.0.0.1:8372", "http://127.0.0.1:8372/v0", "ftp://127.0.0.1:21", "",
    ]) {
      expect(make(url)).toEqual({ ok: false, error: { kind: "not-loopback", url } });
    }
  });
});

describe("request building", () => {
  test("a read: GET, encoded path params and query, undefined query values left out, no CSRF or idempotency header, no body", async () => {
    const { c, calls } = client([json(200, { items: [], total: 0 })]);
    await c.call("get-v0-city-by-city-name-beads", {
      path: { cityName: "my city" },
      query: { limit: 50, status: "in_progress", cursor: "v1:a b", assignee: undefined },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8372/v0/city/my%20city/beads?limit=50&status=in_progress&cursor=v1%3Aa%20b");
    expect(calls[0]!.init).toEqual({ method: "GET", headers: { Accept: "application/json, application/problem+json" } });
  });

  test("a mutation sends X-GC-Request: herdr-gascity/<version>", async () => {
    const { c, calls } = client([json(200, { status: "ok" })]);
    await c.call("post-v0-city-by-city-name-bead-by-id-reopen", { path: { cityName: "c", id: "fe-1" } });
    expect(X_GC_REQUEST).toBe(`herdr-gascity/${MOD_VERSION}`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers["X-GC-Request"]).toBe(X_GC_REQUEST);
    expect(calls[0]!.init.headers["Idempotency-Key"]).toBeUndefined();
    expect(calls[0]!.init.body).toBeUndefined();
  });

  test("Idempotency-Key is sent on an operation that declares it", async () => {
    const { c, calls } = client([json(201, { id: "fe-1", title: "t", status: "open", issue_type: "task", created_at: "2026-12-10T00:00:00Z" })]);
    await c.call("create-bead", { path: { cityName: "c" }, body: { title: "t" }, idempotencyKey: "k-1" });
    expect(calls[0]!.init.headers).toEqual({
      Accept: "application/json, application/problem+json", "Content-Type": "application/json", "X-GC-Request": X_GC_REQUEST, "Idempotency-Key": "k-1",
    });
  });

  test("a JSON body gets Content-Type and is serialized once", async () => {
    const { c, calls } = client([json(200, { status: "slung", target: "worker" })]);
    await c.call("post-v0-city-by-city-name-sling", { path: { cityName: "c" }, body: { target: "worker", bead: "fe-1" } });
    expect(calls[0]!.init.headers["Content-Type"]).toBe("application/json");
    expect(calls[0]!.init.body).toBe('{"target":"worker","bead":"fe-1"}');
  });

  test("a request body over herdr's 8 MiB cap is refused before sending", async () => {
    const { c, calls } = client([]);
    const r = await c.call("create-bead", {
      path: { cityName: "c" }, body: { title: "t", description: "é".repeat(HERDR_FETCH_MAX_BODY_BYTES / 2) }, idempotencyKey: "k",
    });
    expect(calls).toHaveLength(0);
    expect(r).toEqual({ ok: false, error: { kind: "too-large", url: "http://127.0.0.1:8372/v0/city/c/beads", direction: "request", limitBytes: HERDR_FETCH_MAX_BODY_BYTES } });
  });
});

describe("responses", () => {
  test("2xx decodes to the typed model", async () => {
    const { c } = client([json(200, SESSION)]);
    const r = await c.call("get-v0-city-by-city-name-session-by-id", { path: { cityName: "c", id: "s-1" }, query: { peek: true, peek_lines: 40 } });
    expect(r.ok && r.value.id).toBe("s-1");
  });

  test("a list decodes element by element", async () => {
    const { c } = client([json(200, { items: [SESSION, { id: "s-2" }], total: 2 })]);
    const r = await c.call("get-v0-city-by-city-name-sessions", { path: { cityName: "c" }, query: { limit: 500 } });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value.items.map((s) => s.id)).toEqual(["s-1"]);
    expect(r.value.unreadable.map((u) => [u.index, u.id, u.error.path])).toEqual([[1, "s-2", "items[1].title"]]);
    expect(r.value.total).toBe(2);
    expect(r.value.partial_errors).toEqual([]);
  });

  test("a 2xx body that is not JSON is a decode error", async () => {
    const { c } = client([{ status: 200, body: "<html>" }]);
    const r = await c.call("get-health", { path: {} });
    expect(r.ok ? null : r.error).toMatchObject({ kind: "decode", operationId: "get-health", path: "" });
  });

  test("a 2xx body missing a required field is a decode error naming the path", async () => {
    const { c } = client([json(200, { status: "ok", version: "1", uptime_sec: 1, cities_total: 1 })]);
    const r = await c.call("get-health", { path: {} });
    expect(r.ok ? null : r.error).toEqual({
      kind: "decode", operationId: "get-health", path: "cities_running", issues: ["cities_running: missing required number"],
    });
  });

  test("non-2xx goes through the problem mapping", async () => {
    const { c } = client([json(403, { status: 403, title: "Forbidden", detail: "csrf: X-GC-Request header required on mutation endpoints" })]);
    const r = await c.call("post-v0-city-by-city-name-session-by-id-wake", { path: { cityName: "c", id: "s" } });
    expect(r).toEqual({ ok: false, error: { kind: "csrf-rejected" } });
  });
});

describe("transport failures (herdr fetch rejections)", () => {
  const WAKE = { path: { cityName: "c", id: "s-1" } } as const;
  const health = (reply: Reply) => client([reply]).c.call("get-health", { path: {} });

  test("connection refused -> unreachable with herdr's message", async () => {
    const cause = "fetching http://127.0.0.1:8372/health failed: error sending request for url (http://127.0.0.1:8372/health)";
    expect(await health({ rejects: new Error(cause) }))
      .toEqual({ ok: false, error: { kind: "unreachable", url: "http://127.0.0.1:8372/health", cause } });
  });

  test("a rejection that took herdr's whole 30 s timeout -> timeout", async () => {
    const r = await health({ rejects: new Error("fetching http://127.0.0.1:8372/health failed: error sending request"), afterMs: HERDR_FETCH_TIMEOUT_MS });
    expect(r).toEqual({ ok: false, error: { kind: "timeout", url: "http://127.0.0.1:8372/health", ms: HERDR_FETCH_TIMEOUT_MS } });
  });

  test("time a request spent queued in the fetch budget does not count: the rejection's hostElapsedMs wins", async () => {
    const refused = Object.assign(new Error("error sending request: connection refused"), { hostElapsedMs: 100 });
    const r = await health({ rejects: refused, afterMs: HERDR_FETCH_TIMEOUT_MS + 5_000 });
    expect(r).toEqual({ ok: false, error: { kind: "unreachable", url: "http://127.0.0.1:8372/health", cause: "error sending request: connection refused" } });
    const slow = Object.assign(new Error("error sending request"), { hostElapsedMs: HERDR_FETCH_TIMEOUT_MS });
    const t = await health({ rejects: slow, afterMs: 5 });
    expect(t.ok ? null : t.error.kind).toBe("timeout");
  });

  test("a request the fetch budget cancelled is `cancelled`, never a timeout, however long it took", async () => {
    const closed = Object.assign(new Error("gascity: request cancelled"), { hostElapsedMs: 35_000, cancelled: "copy-closed" });
    expect(await health({ rejects: closed, afterMs: 35_000 }))
      .toEqual({ ok: false, error: { kind: "cancelled", url: "http://127.0.0.1:8372/health", reason: "copy-closed" } });
    const dropped = Object.assign(new Error("gascity: request dropped"), { hostElapsedMs: 0, cancelled: "abandoned" });
    expect(await health({ rejects: dropped }))
      .toEqual({ ok: false, error: { kind: "cancelled", url: "http://127.0.0.1:8372/health", reason: "abandoned" } });
  });

  test("a mutation cancelled in flight may have been applied: outcome-unknown; one dropped before it was sent is just cancelled", async () => {
    const wake = (cause: Error) => client([{ rejects: cause }]).c.call("post-v0-city-by-city-name-session-by-id-wake", WAKE);
    expect(await wake(Object.assign(new Error("x"), { hostElapsedMs: 35_000, cancelled: "copy-closed" }))).toEqual({
      ok: false, error: { kind: "outcome-unknown", requestId: null, operationId: "post-v0-city-by-city-name-session-by-id-wake", cause: "cancelled" },
    });
    expect(await wake(Object.assign(new Error("x"), { hostElapsedMs: 0, cancelled: "abandoned" }))).toEqual({
      ok: false, error: { kind: "cancelled", url: "http://127.0.0.1:8372/v0/city/c/session/s-1/wake", reason: "abandoned" },
    });
  });

  test("a rejection whose message says it timed out -> timeout, however fast", async () => {
    const r = await health({ rejects: new Error("reading response from http://127.0.0.1:8372/health failed: operation timed out") });
    expect(r.ok ? null : r.error.kind).toBe("timeout");
  });

  test("herdr's 8 MiB response cap -> too-large", async () => {
    const r = await health({ rejects: new Error("response body from http://127.0.0.1:8372/health exceeded the 8388608 byte limit") });
    expect(r).toEqual({ ok: false, error: { kind: "too-large", url: "http://127.0.0.1:8372/health", direction: "response", limitBytes: HERDR_FETCH_MAX_BODY_BYTES } });
  });

  test("a synchronous throw from fetch is classified, not thrown", async () => {
    const r = await health({ throws: new TypeError("HTTP request GET http://127.0.0.1:8372/health is not granted") });
    expect(r.ok ? null : r.error.kind).toBe("unreachable");
  });

  test("a rejection with a non-Error value keeps its text", async () => {
    expect(await health({ rejects: "socket closed" }))
      .toEqual({ ok: false, error: { kind: "unreachable", url: "http://127.0.0.1:8372/health", cause: "socket closed" } });
  });

  test("a mutation that times out, loses its connection or overflows is outcome-unknown", async () => {
    const cases: [Reply, OutcomeUnknownCause][] = [
      [{ rejects: new Error("x"), afterMs: HERDR_FETCH_TIMEOUT_MS }, "timeout"],
      [{ rejects: new Error("fetching … failed: connection reset") }, "unreachable"],
      [{ rejects: new Error("response body from … exceeded the 8388608 byte limit") }, "too-large"],
    ];
    for (const [reply, cause] of cases) {
      const r = await client([reply]).c.call("post-v0-city-by-city-name-session-by-id-wake", WAKE);
      expect(r).toEqual({
        ok: false,
        error: { kind: "outcome-unknown", requestId: null, operationId: "post-v0-city-by-city-name-session-by-id-wake", cause },
      });
    }
  });

  test("a mutation answered 5xx (but 501) or 409 idempotency-in-flight is outcome-unknown, with gc's text; a read is a plain http error", async () => {
    const op = "post-v0-city-by-city-name-session-by-id-wake";
    const at = async (reply: Reply) => (await client([reply]).c.call(op, WAKE));
    expect(await at(json(503, { status: 503, title: "Service Unavailable", code: "store-unavailable", detail: "write_unconfirmed: not confirmed" }))).toEqual({
      ok: false, error: { kind: "outcome-unknown", requestId: null, operationId: op, cause: "server-error", issues: ["gc answered 503: write_unconfirmed: not confirmed"] },
    });
    expect(await at({ status: 500, body: "boom" })).toMatchObject({ ok: false, error: { kind: "outcome-unknown", cause: "server-error", issues: ["gc answered 500: boom"] } });
    expect(await at(json(409, { status: 409, title: "Idempotency Key In Flight", code: "idempotency-in-flight", detail: "in_flight: still running" }))).toMatchObject({
      ok: false, error: { kind: "outcome-unknown", cause: "idempotency-in-flight" },
    });
    expect(await at(json(501, { status: 501, title: "Not Implemented", code: "not-implemented", detail: "unsupported" }))).toMatchObject({ ok: false, error: { kind: "http", status: 501 } });
    expect(await at(json(409, { status: 409, title: "Conflict", code: "session-conflict", detail: "closed" }))).toMatchObject({ ok: false, error: { kind: "http", status: 409 } });
    const read = await client([json(503, { status: 503, title: "Service Unavailable" })]).c.call("get-health", { path: {} });
    expect(read).toMatchObject({ ok: false, error: { kind: "http", status: 503 } });
  });

  test("text() rejecting is handled like a fetch rejection", async () => {
    const host = fakeHost([]);
    const fetch: HostFetch = (url) =>
      Promise.resolve({ status: 200, ok: true, url, text: () => Promise.reject(new Error("body read failed")) });
    const made = createGcClient({ baseUrl: "http://127.0.0.1:8372", fetch, now: host.now });
    const r = made.ok ? await made.value.call("get-health", { path: {} }) : null;
    expect(r).toEqual({ ok: false, error: { kind: "unreachable", url: "http://127.0.0.1:8372/health", cause: "body read failed" } });
  });
});

describe("no automatic retries", () => {
  test("a failed mutation is sent exactly once", async () => {
    for (const reply of [json(503, { status: 503, title: "Service Unavailable" }), { rejects: new Error("reset") } as Reply]) {
      const { c, calls } = client([reply, OK, OK]);
      await c.call("post-v0-city-by-city-name-session-by-id-kill", { path: { cityName: "c", id: "s" }, query: { force: true } });
      expect(calls).toHaveLength(1);
    }
  });

  test("a failed read is sent exactly once (backoff belongs to the sync engine)", async () => {
    const { c, calls } = client([{ rejects: new Error("refused") }, OK]);
    await c.call("get-v0-cities", { path: {} });
    expect(calls).toHaveLength(1);
  });
});

describe("a mutation gc answered with an unreadable 2xx body is outcome-unknown, never a plain decode error", () => {
  const cases: [string, () => Promise<unknown>][] = [
    ["200 sling with a renamed field", () => client([json(200, { status: "slung", target_id: "worker" })]).c
      .call("post-v0-city-by-city-name-sling", { path: { cityName: "c" }, body: { target: "worker", bead: "fe-1" } })],
    ["201 create-bead with an empty body", () => client([{ status: 201, body: "" }]).c
      .call("create-bead", { path: { cityName: "c" }, body: { title: "t" }, idempotencyKey: "k" })],
    ["202 create-session without request_id", () => client([json(202, { status: "accepted", event_cursor: "9" })]).c
      .call("create-session", { path: { cityName: "c" }, body: { kind: "agent", name: "worker" } })],
  ];
  for (const [name, run] of cases) {
    test(name, async () => {
      const r = (await run()) as { ok: boolean; error?: { kind: string; cause?: string; requestId?: unknown; issues?: string[] } };
      expect(r.ok).toBe(false);
      expect(r.error).toMatchObject({ kind: "outcome-unknown", cause: "unreadable-response", requestId: null });
      expect(r.error?.issues?.length).toBeGreaterThan(0);
    });
  }

  test("a read with the same body problem stays a decode error", async () => {
    const r = await client([{ status: 200, body: "" }]).c.call("get-health", { path: {} });
    expect(r.ok ? null : r.error.kind).toBe("decode");
  });
});

describe("responses must come from the same loopback origin (herdr's fetch follows redirects)", () => {
  test("a read redirected off loopback -> not-loopback with the final URL", async () => {
    const r = await client([{ ...(json(200, { status: "ok" }) as { status: number; body: string }), finalUrl: "http://10.0.0.9:8372/health" }]).c
      .call("get-health", { path: {} });
    expect(r).toEqual({ ok: false, error: { kind: "not-loopback", url: "http://10.0.0.9:8372/health" } });
  });

  test("a read redirected to another loopback port is refused too", async () => {
    const r = await client([{ status: 200, body: "{}", finalUrl: "http://127.0.0.1:9999/health" }]).c.call("get-health", { path: {} });
    expect(r.ok ? null : r.error.kind).toBe("not-loopback");
  });

  test("a mutation redirected off loopback -> outcome-unknown", async () => {
    const r = await client([{ status: 200, body: "{}", finalUrl: "http://evil.example:80/x" }]).c
      .call("post-v0-city-by-city-name-session-by-id-wake", { path: { cityName: "c", id: "s" } });
    expect(r).toEqual({
      ok: false,
      error: { kind: "outcome-unknown", requestId: null, operationId: "post-v0-city-by-city-name-session-by-id-wake", cause: "redirected", issues: ["answered from http://evil.example:80/x"] },
    });
  });

  test("an error answer redirected off loopback is refused before its body is trusted", async () => {
    const r = await client([{ status: 403, body: JSON.stringify({ status: 403, detail: "csrf: x" }), finalUrl: "http://evil.example/x" }]).c
      .call("get-health", { path: {} });
    expect(r.ok ? null : r.error.kind).toBe("not-loopback");
  });

  test("the same origin with a different path is fine", async () => {
    const r = await client([{ status: 200, body: JSON.stringify({ items: [], total: 0 }), finalUrl: "http://127.0.0.1:8372/v0/cities/" }]).c
      .call("get-v0-cities", { path: {} });
    expect(r.ok).toBe(true);
  });
});
