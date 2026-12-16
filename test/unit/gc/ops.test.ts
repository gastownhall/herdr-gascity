// ops.ts: one typed function per used operation. Every
// function is called against a recording fetch; together they must hit every
// operation in api/used-surface.json, with X-GC-Request on every mutation and
// Idempotency-Key exactly where the pinned spec declares it.

import { describe, expect, test } from "bun:test";
import { createGcClient, X_GC_REQUEST, type GcClient, type HostRequest } from "../../../src/gc/client.ts";
import { OPERATIONS, type OperationId } from "../../../src/gc/operations.gen.ts";
import * as ops from "../../../src/gc/ops.ts";
import usedSurface from "../../../api/used-surface.json";

interface Sent {
  url: string;
  init: HostRequest;
}

function recorder(): { c: GcClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const made = createGcClient({
    baseUrl: "http://127.0.0.1:8372",
    fetch: (url, init) => {
      sent.push({ url, init });
      // Every call fails the same way; this test is about what is sent.
      return Promise.resolve({ status: 418, ok: false, url, text: () => Promise.resolve("") });
    },
  });
  if (!made.ok) throw new Error("client");
  return { c: made.value, sent };
}

/** The operation a sent request addresses, from the pinned path templates. */
function operationOf(method: string, url: string): OperationId {
  const path = new URL(url).pathname;
  const hits = (Object.keys(OPERATIONS) as OperationId[]).filter((id) => {
    const op = OPERATIONS[id];
    const re = new RegExp(`^${op.path.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    return op.method === method && re.test(path);
  });
  if (hits.length !== 1) throw new Error(`${method} ${path} matches ${hits.join(", ") || "no operation"}`);
  return hits[0]!;
}

const C = "my-city";
const K = "key-1";

/** Every ops function, called once, with the exact request it must send. */
const CASES: [string, (c: GcClient) => Promise<unknown>, string, string][] = [
  ["getHealth", (c) => ops.getHealth(c), "GET", "/health"],
  ["listCities", (c) => ops.listCities(c), "GET", "/v0/cities"],
  ["listRigs", (c) => ops.listRigs(c, C), "GET", "/v0/city/my-city/rigs"],
  ["listAgents", (c) => ops.listAgents(c, C), "GET", "/v0/city/my-city/agents"],
  ["listSessions", (c) => ops.listSessions(c, C, { limit: 500, cursor: "abc" }), "GET", "/v0/city/my-city/sessions?limit=500&cursor=abc"],
  ["listSessions (template)", (c) => ops.listSessions(c, C, { template: "frontend/worker" }), "GET", "/v0/city/my-city/sessions?template=frontend%2Fworker"],
  ["getSession", (c) => ops.getSession(c, C, "s-1"), "GET", "/v0/city/my-city/session/s-1"],
  ["getSessionTranscript (tail)", (c) => ops.getSessionTranscript(c, C, "s-1", { tail: "1" }), "GET", "/v0/city/my-city/session/s-1/transcript?tail=1"],
  ["listPending", (c) => ops.listPending(c, C), "GET", "/v0/city/my-city/pending"],
  ["getSessionPending", (c) => ops.getSessionPending(c, C, "s-1"), "GET", "/v0/city/my-city/session/s-1/pending"],
  ["listReadyBeads", (c) => ops.listReadyBeads(c, C), "GET", "/v0/city/my-city/beads/ready"],
  ["listBeads", (c) => ops.listBeads(c, C, { status: "closed", limit: 100, cursor: "v1:abc" }), "GET", "/v0/city/my-city/beads?status=closed&limit=100&cursor=v1%3Aabc"],
  ["getBead", (c) => ops.getBead(c, C, "fe-1"), "GET", "/v0/city/my-city/bead/fe-1"],
  ["pollEvents", (c) => ops.pollEvents(c, C, { limit: 50 }), "GET", "/v0/city/my-city/events?limit=50"],
  ["pollEvents (by type)", (c) => ops.pollEvents(c, C, { limit: 100, type: "request.failed" }), "GET", "/v0/city/my-city/events?limit=100&type=request.failed"],
  ["createSession", (c) => ops.createSession(c, C, { kind: "agent", name: "worker" }), "POST", "/v0/city/my-city/sessions"],
  ["submitSession", (c) => ops.submitSession(c, C, "s-1", { message: "hi", intent: "default" }), "POST", "/v0/city/my-city/session/s-1/submit"],
  ["sendSessionMessage", (c) => ops.sendSessionMessage(c, C, "s-1", { message: "hi" }), "POST", "/v0/city/my-city/session/s-1/messages"],
  ["respondSession", (c) => ops.respondSession(c, C, "s-1", { action: "approve", request_id: "p-1" }), "POST", "/v0/city/my-city/session/s-1/respond"],
  ["wakeSession", (c) => ops.wakeSession(c, C, "s-1"), "POST", "/v0/city/my-city/session/s-1/wake"],
  ["suspendSession", (c) => ops.suspendSession(c, C, "s-1"), "POST", "/v0/city/my-city/session/s-1/suspend"],
  ["stopSession", (c) => ops.stopSession(c, C, "s-1"), "POST", "/v0/city/my-city/session/s-1/stop"],
  ["closeSession", (c) => ops.closeSession(c, C, "s-1"), "POST", "/v0/city/my-city/session/s-1/close"],
  ["killSession", (c) => ops.killSession(c, C, "s-1", { force: true }), "POST", "/v0/city/my-city/session/s-1/kill?force=true"],
  ["agentAction (city agent)", (c) => ops.agentAction(c, C, "worker", "suspend"), "POST", "/v0/city/my-city/agent/worker/suspend"],
  ["agentAction (rig agent)", (c) => ops.agentAction(c, C, "frontend/builder", "resume"), "POST", "/v0/city/my-city/agent/frontend/builder/resume"],
  ["rigAction", (c) => ops.rigAction(c, C, "frontend", "restart"), "POST", "/v0/city/my-city/rig/frontend/restart"],
  ["sling", (c) => ops.sling(c, C, { target: "worker", bead: "fe-1" }), "POST", "/v0/city/my-city/sling"],
  ["createBead", (c) => ops.createBead(c, C, { title: "t" }, K), "POST", "/v0/city/my-city/beads"],
  ["closeBead", (c) => ops.closeBead(c, C, "fe-1"), "POST", "/v0/city/my-city/bead/fe-1/close"],
  ["reopenBead", (c) => ops.reopenBead(c, C, "fe-1"), "POST", "/v0/city/my-city/bead/fe-1/reopen"],
];

describe("each ops function sends its operation", () => {
  for (const [name, call, method, path] of CASES) {
    test(name, async () => {
      const { c, sent } = recorder();
      await call(c);
      expect(sent).toHaveLength(1);
      const { url, init } = sent[0]!;
      expect([init.method, url.slice("http://127.0.0.1:8372".length)]).toEqual([method, path]);
      const op = OPERATIONS[operationOf(init.method, url)];
      expect(init.headers["X-GC-Request"]).toBe(init.method === "GET" ? undefined : X_GC_REQUEST);
      expect(init.headers["Idempotency-Key"]).toBe(op.idempotencyKey ? K : undefined);
    });
  }
});

describe("the used surface", () => {
  test("ops.ts reaches exactly the operations in api/used-surface.json", async () => {
    const hit = new Set<OperationId>();
    for (const [, call] of CASES) {
      const { c, sent } = recorder();
      await call(c);
      for (const s of sent) hit.add(operationOf(s.init.method, s.url));
    }
    expect([...hit].sort()).toEqual(Object.keys(usedSurface.operations).sort() as OperationId[]);
  });

  test("ops.ts exports nothing but the tested functions", () => {
    const tested = new Set(CASES.map(([name]) => name.split(" ")[0]!));
    // isInfrastructure is a pure predicate on a bead, tested below
    const exported = Object.entries(ops).filter(([k, v]) => typeof v === "function" && k !== "isInfrastructure").map(([k]) => k);
    expect(exported.filter((k) => !tested.has(k))).toEqual([]);
  });

  test("the event poll can never block: pollEvents sends no index or wait", async () => {
    const { c, sent } = recorder();
    // @ts-expect-error index/wait are not part of pollEvents' query type
    await ops.pollEvents(c, C, { limit: 50, index: "9", wait: "24s" });
    expect(sent[0]!.url).toBe("http://127.0.0.1:8372/v0/city/my-city/events?limit=50");
  });
});

describe("isInfrastructure: gc's own bookkeeping beads, by the fields gc sets", () => {
  const bead = (extra: Partial<Parameters<typeof ops.isInfrastructure>[0]>) => ({ issue_type: "task", labels: [] as string[], ...extra });

  test("session, message, molecule and gate beads", () => {
    for (const t of ["session", "message", "molecule", "gate"]) expect(ops.isInfrastructure(bead({ issue_type: t }))).toBe(true);
  });

  test("order runs: the order-tracking and order-run:* labels", () => {
    expect(ops.isInfrastructure(bead({ labels: ["order-tracking"] }))).toBe(true);
    expect(ops.isInfrastructure(bead({ labels: ["exec", "order-run:gate-sweep"] }))).toBe(true);
  });

  test("workflow scaffolding and convoys: gc.step_ref, gc.kind, gc.synthetic metadata", () => {
    expect(ops.isInfrastructure(bead({ metadata: { "gc.step_ref": "mol-do-work.drain" } }))).toBe(true);
    expect(ops.isInfrastructure(bead({ metadata: { "gc.kind": "workflow" } }))).toBe(true);
    expect(ops.isInfrastructure(bead({ issue_type: "convoy", metadata: { "gc.synthetic": "true" } }))).toBe(true);
  });

  test("a task is work, whatever its title or other labels and metadata say", () => {
    expect(ops.isInfrastructure(bead({}))).toBe(false);
    expect(ops.isInfrastructure(bead({ labels: ["p1", "ui"], metadata: { "gc.work_outcome": "shipped", "gc.routed_to": "worker" } }))).toBe(false);
  });
});
