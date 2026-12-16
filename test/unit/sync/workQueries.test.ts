// The work board's reads (sync/workQueries.ts) against a gc shaped like the
// real one: the city's own store full of order-run housekeeping, rig stores
// holding the real task beads next to workflow scaffolding, lists that page by
// next_cursor, and one scope that fails.

import { describe, expect, test } from "bun:test";
import { createGcClient, type HostFetch } from "../../../src/gc/client.ts";
import { isInfrastructure } from "../../../src/gc/ops.ts";
import { MAX_CLOSED_RECENT, MAX_SCOPES, SEED_MAX_PAGES, SEED_PAGE, closedSeed, inProgressWork, readyWork, scopesOf } from "../../../src/sync/workQueries.ts";

const CITY = "gc-city";
let n = 0;
const bead = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, status: "closed", issue_type: "task", labels: [], created_at: `2026-12-15T${String(10 + Math.floor(n / 60)).padStart(2, "0")}:${String(n++ % 60).padStart(2, "0")}:00Z`, ...extra,
});
const order = (id: string) => bead(id, { labels: ["exec", "order-run:gate-sweep", "order-tracking"] });
const step = (id: string) => bead(id, { title: "Close drain step and signal completion", metadata: { "gc.step_ref": "mol-do-work.drain", "gc.root_bead_id": "r" } });
const finalize = (id: string) => bead(id, { title: "Finalize workflow", metadata: { "gc.kind": "workflow-finalize" } });
const root = (id: string) => bead(id, { title: "mol-do-work", metadata: { "gc.kind": "workflow" } });
const convoy = (id: string) => bead(id, { issue_type: "convoy", title: "input convoy for x", metadata: { "gc.synthetic": "true" } });
const session = (id: string) => bead(id, { issue_type: "session" });
const task = (id: string, extra: Record<string, unknown> = {}) => bead(id, { title: `Do the task ${id}`, metadata: { "gc.work_outcome": "shipped" }, ...extra });

type Page = { items: unknown[]; next_cursor?: string };
/** A fake gc: answers /beads by `rig`, `status` and `cursor` from `stores`. */
function gc(stores: Record<string, Page[] | "fail">) {
  const seen: string[] = [];
  const fetch: HostFetch = (url) => {
    const u = new URL(url);
    seen.push(`${u.pathname}?${u.searchParams.toString()}`);
    let status = 200;
    let body: unknown = { items: [], total: 0 };
    if (u.pathname.endsWith("/beads/ready")) body = { items: [task("ready-1", { status: "open" })], total: 1 };
    else {
      const pages = stores[u.searchParams.get("rig") ?? ""];
      if (pages === "fail") {
        status = 422;
        body = { title: "Unprocessable", status: 422, detail: "bad scope" };
      } else if (pages !== undefined) {
        const at = Number((u.searchParams.get("cursor") ?? "p0").slice(1));
        const page = pages[at] ?? { items: [] };
        body = { items: page.items, total: page.items.length, ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}) };
      }
    }
    const text = JSON.stringify(body);
    return Promise.resolve({ status, ok: status === 200, url, text: () => Promise.resolve(text) });
  };
  const made = createGcClient({ baseUrl: "http://127.0.0.1:8372", fetch });
  if (!made.ok) throw new Error("client");
  return { c: made.value, seen };
}

const ids = (r: { ok: true; value: { items: { id: string }[] } } | { ok: false }) => (r.ok ? r.value.items.map((b) => b.id) : "error");

describe("what is gc bookkeeping", () => {
  test("types, order-run labels and workflow metadata are; the task beads are not", () => {
    for (const b of [order("o"), step("s"), finalize("f"), root("m"), convoy("c"), session("x"), bead("g", { issue_type: "gate" }), bead("mm", { issue_type: "message" })]) {
      expect([b.id, isInfrastructure(b as never)]).toEqual([b.id, true]);
    }
    expect(isInfrastructure(task("re-d5v") as never)).toBe(false);
    expect(isInfrastructure(bead("gh-cda", { labels: ["ui"], title: "Create hello.sh" }) as never)).toBe(false);
  });
});

describe("scopes", () => {
  test("the city first, then its rigs, never the city twice, at most MAX_SCOPES", () => {
    expect(scopesOf(CITY, ["a", CITY, "b"])).toEqual([CITY, "a", "b"]);
    expect(scopesOf(CITY, Array.from({ length: 30 }, (_, i) => `r${i}`))).toHaveLength(MAX_SCOPES);
  });
});

describe("the closed seed holds the real tasks, not the housekeeping", () => {
  test("a city store of order runs does not crowd out the rigs' task beads; merged newest created first", async () => {
    const city = Array.from({ length: 30 }, (_, i) => order(`gc-${i}`));
    const { c, seen } = gc({
      [CITY]: [{ items: city }],
      repsy: [{ items: [finalize("re-f"), task("re-d5v"), root("re-r"), step("re-s")] }],
      "gc-hello": [{ items: [convoy("gh-c"), task("gh-cda"), step("gh-s")] }],
    });
    const r = await closedSeed(c, CITY, [CITY, "repsy", "gc-hello"], () => {}, () => true);
    expect((ids(r as never) as string[]).slice().sort()).toEqual(["gh-cda", "re-d5v"]);
    expect(seen.filter((s) => s.includes("status=closed")).map((s) => new URL(`http://x${s}`).searchParams.get("rig"))).toEqual([CITY, "repsy", "gc-hello"]);
    const items = (r as { ok: true; value: { items: { created_at: string }[] } }).value.items;
    expect(items[0]!.created_at >= items[1]!.created_at).toBe(true);
  });

  test("a scope pages by next_cursor until it has enough work beads, at most SEED_MAX_PAGES pages", async () => {
    const noise = (p: number) => ({ items: Array.from({ length: SEED_PAGE }, (_, i) => order(`gc-${p}-${i}`)), next_cursor: `p${p + 1}` });
    const { c, seen } = gc({ [CITY]: [noise(0), noise(1), { items: [task("gc-real")], next_cursor: "p3" }, noise(3)] });
    const r = await closedSeed(c, CITY, [CITY], () => {}, () => true);
    expect(ids(r as never)).toEqual(["gc-real"]);
    expect(seen.filter((s) => s.includes("status=closed"))).toHaveLength(SEED_MAX_PAGES);
    expect(seen[1]).toContain("cursor=p1");

    const only = gc({ [CITY]: [noise(0), noise(1), noise(2), { items: [task("never-read")] }] });
    const none = await closedSeed(only.c, CITY, [CITY], () => {}, () => true);
    expect(ids(none as never)).toEqual([]);
    expect(only.seen.filter((s) => s.includes("status=closed"))).toHaveLength(SEED_MAX_PAGES);
  });

  test("it stops at MAX_CLOSED_RECENT work beads and says more exist", async () => {
    const { c } = gc({ r: [{ items: Array.from({ length: MAX_CLOSED_RECENT + 5 }, (_, i) => task(`t-${i}`)) }] });
    const r = await closedSeed(c, CITY, ["r"], () => {}, () => true);
    expect(r.ok && [r.value.items.length, r.value.more]).toEqual([MAX_CLOSED_RECENT, true]);
  });

  test("a scope gc refuses is named and the rest of the board stays; every scope refused is an error", async () => {
    const part = gc({ [CITY]: [{ items: [order("gc-1")] }], repsy: "fail", "gc-hello": [{ items: [task("gh-cda")] }] });
    const r = await closedSeed(part.c, CITY, [CITY, "repsy", "gc-hello"], () => {}, () => true);
    expect(r.ok && ids(r as never)).toEqual(["gh-cda"]);
    expect(r.ok && r.value.scopeErrors.map((e) => [e.scope, e.error.kind])).toEqual([["repsy", "http"]]);
    const all = gc({ a: "fail", b: "fail" });
    expect((await closedSeed(all.c, CITY, ["a", "b"], () => {}, () => true)).ok).toBe(false);
  });
});

describe("in progress and ready", () => {
  test("in progress reads each scope with its own rig filter and drops scaffolding", async () => {
    const { c, seen } = gc({
      [CITY]: [{ items: [] }],
      repsy: [{ items: [task("re-1", { status: "in_progress" }), step("re-s")] }],
    });
    const r = await inProgressWork(c, CITY, [CITY, "repsy"]);
    expect(ids(r as never)).toEqual(["re-1"]);
    expect(r.ok && r.value.hidden).toBe(1);
    expect(seen.map((s) => new URL(`http://x${s}`).searchParams.get("rig"))).toEqual([CITY, "repsy"]);
  });

  test("ready is one read of gc's federated /beads/ready (it takes no rig)", async () => {
    const { c, seen } = gc({});
    const r = await readyWork(c, CITY);
    expect(ids(r as never)).toEqual(["ready-1"]);
    expect(seen).toEqual(["/v0/city/gc-city/beads/ready?"]);
  });
});
