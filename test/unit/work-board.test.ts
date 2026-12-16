// Render tests of the work board in the built bundle (gascity/main.js),
// through the fake herdr / gpui-kit modules: Ready, In progress and Recently
// closed from the shared snapshot, the infrastructure filter chip, a bead's
// detail on click, errors and staleness, plain text only, and the probe.

import { describe, expect, test } from "bun:test";
import { findById, textOf } from "../harness.ts";
import { gc, running, text } from "./panel-fixture.ts";

describe("work board", () => {
  test("three columns from gc's recorded data and the filter chip; the recorded closed seed is all bookkeeping or already open again", async () => {
    const mod = await running();
    const root = mod.render();
    expect(text(root, "gascity-work-title")).toBe("Work");
    expect(text(root, "gascity-work-filter")).toBe("hiding gc bookkeeping beads (session, message, molecule, gate, order runs, workflow steps)");
    expect(text(root, "gascity-col-ready-title")).toBe("Ready (2)");
    expect(text(root, "gascity-card-ready-0")).toBe('gc-24 · P2 · "recorder bead mxpei3b1" · open · task');
    expect(text(root, "gascity-card-ready-1")).toBe('gc-45 · P2 · "recorder bead mxpeiy6q" · open · task');
    expect(text(root, "gascity-col-ready-age")).toMatch(/^data \d+ s old$/);
    expect(text(root, "gascity-col-inprogress-title")).toBe("In progress (0)");
    expect(text(root, "gascity-col-inprogress-empty")).toBe("nothing in progress");
    // gc-45 is closed in the recorded seed and open in the recorded Ready column: it is not listed as closed; the order-run beads are hidden
    expect(text(root, "gascity-col-closed-title")).toBe("Recently closed (0)");
    expect(text(root, "gascity-col-closed-empty")).toBe("nothing closed yet");
  });

  test("a closed work bead of a rig is listed under its divider, with gc's close reason", async () => {
    const base = gc();
    const done = { id: "re-d5v", title: "Do the task", status: "closed", issue_type: "task", labels: [], created_at: "2026-12-10T00:00:00Z", metadata: { close_reason: "shipped" } };
    const mod = await running({
      route: (url) => {
        const u = new URL(url);
        return u.pathname.endsWith("/beads") && u.searchParams.get("status") === "closed" && u.searchParams.get("rig") === "scratch-rig"
          ? { status: 200, body: { items: [done], total: 1 } }
          : base(url);
      },
    });
    const root = mod.render();
    expect(text(root, "gascity-col-closed-title")).toBe("Recently closed (1)");
    expect(text(root, "gascity-col-closed-divider")).toBe("earlier (by creation time)");
    expect(text(root, "gascity-card-earlier-0")).toBe('re-d5v · "Do the task" · closed · task · reason: shipped');
  });

  test("clicking a card opens its detail with the description fetched by id; clicking again or Close closes it", async () => {
    const mod = await running();
    mod.click("gascity-card-ready-1");
    for (let i = 0; i < 3; i++) await mod.tick();
    let root = mod.render();
    expect(text(root, "gascity-card-ready-1")).toBe('▸ gc-45 · P2 · "recorder bead mxpeiy6q" · open · task');
    expect(text(root, "gascity-bead-title")).toBe('Bead gc-45: "recorder bead mxpeiy6q"');
    expect(text(root, "gascity-bead-line-0")).toBe("recorded for the herdr-gascity contract fixtures");
    expect(mod.fetched.filter((f) => f.url.endsWith("/bead/gc-45")).length).toBe(1);
    mod.click("gascity-bead-close");
    expect(findById(mod.render(), "gascity-bead-detail")).toBeUndefined();
    mod.click("gascity-card-ready-1");
    mod.click("gascity-card-ready-1");
    root = mod.render();
    expect(findById(root, "gascity-bead-detail")).toBeUndefined();
  });

  test("a failing column keeps its last cards, greyed, with the error above them", async () => {
    let fail = false;
    const base = gc();
    const mod = await running({
      route: (url) => {
        const u = new URL(url);
        return fail && u.pathname.endsWith("/beads/ready") ? { status: 503, body: { detail: "store\u001b[31m busy" } } : base(url);
      },
    });
    fail = true;
    for (let i = 0; i < 300; i++) await mod.tick(250);
    const root = mod.render();
    expect(text(root, "gascity-col-ready-error")).toBe("ready: gc answered 503: store busy");
    expect(text(root, "gascity-card-ready-0")).toContain("gc-24");
  });

  test("a column whose first read failed says so instead of 'nothing ready'", async () => {
    const base = gc();
    const mod = await running({
      route: (url) => (new URL(url).pathname.endsWith("/beads/ready") ? { status: 400, body: { detail: "bad request" } } : base(url)),
    });
    const root = mod.render();
    expect(text(root, "gascity-col-ready-error")).toBe("ready: gc answered 400: bad request");
    expect(findById(root, "gascity-col-ready-empty")).toBeUndefined();
  });

  test("gc-supplied bead text is drawn without escapes or control characters", async () => {
    const base = gc();
    const mod = await running({
      route: (url) => {
        const u = new URL(url);
        if (u.pathname.endsWith("/beads/ready")) {
          return { status: 200, body: { total: 1, items: [{ id: "x-\u001b]8;;http://evil\u00071", title: "pay\u202e now\r\nplease", status: "open", issue_type: "task", labels: ["a\u0000b"], created_at: "t", assignee: "w\u001b[2J1" }] } };
        }
        return base(url);
      },
    });
    expect(text(mod.render(), "gascity-card-ready-0")).toBe('x-1 · "pay now please" · open · task · → w1 · [ab]');
  });

  test("the probe carries the board and the selected bead with its close reason", async () => {
    const written = new Map<string, string>();
    const base = gc();
    const done = { id: "re-d5v", title: "Do the task", status: "closed", issue_type: "task", labels: [], created_at: "2026-12-10T00:00:00Z", metadata: { close_reason: "shipped" } };
    const mod = await running({
      shared: { "gascity.probe": true }, written,
      route: (url) => {
        const u = new URL(url);
        return u.pathname.endsWith("/beads") && u.searchParams.get("status") === "closed" && u.searchParams.get("rig") === "scratch-rig"
          ? { status: 200, body: { items: [done], total: 1 } }
          : u.pathname.endsWith("/bead/re-d5v") ? { status: 200, body: done } : base(url);
      },
    });
    mod.click("gascity-card-earlier-0");
    for (let i = 0; i < 3; i++) await mod.tick();
    const doc = JSON.parse(written.get("/home/person/.config/herdr-app/data/gascity-probe/probe.json") ?? "null");
    expect(doc.board.ready.cards.map((c: { id: string }) => c.id)).toEqual(["gc-24", "gc-45"]);
    expect(doc.board.closed.earlier[0]).toEqual({ id: "re-d5v", title: "Do the task", close_reason: "shipped", assignee: null });
    expect(doc.bead_detail).toMatchObject({ id: "re-d5v", close_reason: "shipped" });
  });
});
