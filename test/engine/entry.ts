// The engine-parity probe: the gc client, the decoders
// and the host schemas, bundled exactly as the mod bundles them, run over
// every recorded fixture. parity.test.ts runs this same bundle in bun and in
// QuickJS (quickjs-ng) with the Function constructor and eval poisoned, and
// requires identical results.

import { createGcClient, type HostFetch } from "../../src/gc/client.ts";
import { unrecognizedIn } from "../../src/gc/decode.ts";
import { failedOutcome, findRequestEvent, succeededDetail } from "../../src/gc/events.ts";
import { OPERATIONS, type OperationId } from "../../src/gc/operations.gen.ts";
import type { TypedEventStreamEnvelope } from "../../src/gc/types.gen.ts";
import { jitlessEnabled } from "../../src/gc/zod.ts";
import { decodeTerminals } from "../../src/host.schemas.ts";
import { sessionRespond, sessionStop, sessionSubmit, sessionWake } from "../../src/actions/session.ts";
import { beadCreate } from "../../src/actions/work.ts";
import { SyncRegistry, TICK_MS } from "../../src/sync/registry.ts";
import { activityModel } from "../../src/vm/activity.ts";
import type { EventBatch } from "../../src/sync/store.ts";
import { agentsModel } from "../../src/vm/agents.ts";
import { beadDetailModel, boardModel } from "../../src/vm/board.ts";
import { detailModel } from "../../src/vm/detail.ts";
import { errorText } from "../../src/vm/errorText.ts";
import { cleanLine, cleanText } from "../../src/vm/sanitize.ts";
import { formatCommand, parseCommand } from "../../src/commands.ts";
import { CommandBook } from "../../src/commandBook.ts";
import { focusToApply, nextFocus } from "../../src/notify/focus.ts";
import { NeedsYouNotifier } from "../../src/notify/needsYou.ts";
import { decodeScene } from "../../src/host.schemas.ts";
import { openUrlIssue, probePathIssue } from "../../src/hostGuards.ts";
import { attachArgv, attachArgvIssue, supportsNoStart } from "../../src/terminal/argv.ts";
import { openTerminal, type TerminalHost } from "../../src/terminal/attach.ts";
import { resolveBinding } from "../../src/terminal/binding.ts";

/** One fixture as the test passes it in. */
export interface ProbeFixture {
  op: string;
  name: string;
  status: number;
  body: unknown;
}

/** What the probe reports per fixture: enough to compare engines exactly. */
export interface ProbeResult {
  fixture: string;
  ok: boolean;
  summary: unknown;
}

async function one(f: ProbeFixture): Promise<ProbeResult> {
  const op = f.op as OperationId;
  const fetch: HostFetch = (url) =>
    Promise.resolve({ status: f.status, ok: f.status >= 200 && f.status < 300, url, text: () => Promise.resolve(JSON.stringify(f.body)) });
  const made = createGcClient({ baseUrl: "http://127.0.0.1:8372", fetch, now: () => 0 });
  if (!made.ok) return { fixture: `${f.op}/${f.name}`, ok: false, summary: made.error };
  const meta = OPERATIONS[op];
  const path: Record<string, string> = {};
  for (const p of meta.pathParams) path[p] = p === "action" ? "suspend" : "x";
  const r = await made.value.call(op, { path, query: {}, body: meta.body ? {} : undefined, idempotencyKey: "k" } as never);
  if (!r.ok) return { fixture: `${f.op}/${f.name}`, ok: false, summary: r.error };
  // A recorded request-outcome page: what the ledger would read from it.
  const type = /^request-(result-session-(?:create|submit|message)|failed)$/.exec(f.name)?.[1];
  let outcome: unknown = null;
  if (op === "get-v0-city-by-city-name-events" && type !== undefined) {
    const items = (r.value as { items: TypedEventStreamEnvelope[] }).items;
    const id = (items[0]?.payload as { request_id: string }).request_id;
    const eventType = type === "failed" ? "request.failed" : `request.${type.replace("result-session-", "result.session.")}`;
    const found = findRequestEvent(items, 100, eventType, id, 0);
    if (found.event === null) outcome = "not found";
    else if (type === "failed") outcome = failedOutcome(found.event);
    else outcome = succeededDetail(`session.${type.slice("result-session-".length)}` as "session.create", found.event);
  }
  return { fixture: `${f.op}/${f.name}`, ok: true, summary: { value: r.value, unrecognized: unrecognizedIn(r.value), outcome } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Lets queued promise reactions run (no setImmediate in QuickJS). */
async function settle(): Promise<void> {
  for (let i = 0; i < 400; i++) await Promise.resolve();
}

/**
 * The sync engine on an injected clock, serving the recorded fixtures: two
 * copies of one city, a driver hand-off, events that invalidate (a bead
 * closes: it leaves Ready and heads Recently closed; one closes and is
 * reopened; an infrastructure bead closes), a watched bead, and a gc outage
 * with backoff. Reports what it requested and what it holds.
 */
async function syncScenario(fixtures: ProbeFixture[]): Promise<unknown> {
  let now = 1_000_000;
  // Each open copy ticks its subscription every TICK_MS, as main.ts will from its own timer.
  const ticking = new Set<{ tick(): number }>();
  const advance = async (ms: number) => {
    const target = now + ms;
    await settle();
    while (now + TICK_MS <= target) {
      now += TICK_MS;
      for (const sub of ticking) sub.tick();
      await settle();
    }
    now = target;
    await settle();
  };
  const body = (op: string, name: string) => fixtures.find((f) => f.op === op && f.name === name)?.body;
  const events: { seq: number; type: string; subject: string; payload?: unknown }[] = [{ seq: 1, type: "order.fired", subject: "gate-sweep" }];
  const carried = (id: string, status: string, issueType = "task") => ({ bead: { id, title: id, status, issue_type: issueType, labels: null, created_at: "t" } });
  const closedIds = () => new Set(events.filter((e) => e.type === "bead.closed").map((e) => e.subject));
  const paths: string[] = [];
  let down = false;
  const keys: string[] = [];
  let hangPosts = false;
  let stops = 0;
  /** The work action's requests: path, body, and whether an Idempotency-Key was sent (UUID-shaped). */
  const workPosts: { path: string; body: unknown; key: "uuid" | "none" | "other" }[] = [];
  const keyKind = (k: string | undefined) => (k === undefined ? "none" : UUID.test(k) ? "uuid" : "other");
  const fetch: HostFetch = (url, init) => {
    const path = url.replace("http://127.0.0.1:8372", "");
    paths.push(path);
    if (down) return Promise.reject(new Error("error sending request: connection refused"));
    let reply: unknown = { items: [], total: 0 };
    let status = 200;
    if (init.method === "POST" && (path.endsWith("/beads") || path.endsWith("/sling"))) {
      // A new bead slung to an agent: create (201, the recorded bead), then sling (the recorded answer).
      workPosts.push({ path, body: JSON.parse(init.body ?? "null"), key: keyKind(init.headers["Idempotency-Key"]) });
      status = path.endsWith("/beads") ? 201 : 200;
      reply = path.endsWith("/beads") ? body("create-bead", "ok") : body("post-v0-city-by-city-name-sling", "ok");
    } else if (init.method === "POST") {
      keys.push(init.headers["Idempotency-Key"] ?? "");
      if (hangPosts) return new Promise(() => {});
      if (path.endsWith("/respond")) {
        status = 202;
        reply = body("respond-session", "accepted");
      } else if (path.endsWith("/stop")) {
        // The first stop gets a server error that may have landed; the retry is answered.
        status = stops++ === 0 ? 503 : 200;
        reply = status === 503 ? { title: "Service Unavailable", status: 503, detail: "write_unconfirmed: not confirmed" } : { status: "ok", id: "gc-38" };
      } else {
        status = 202;
        reply = body("submit-session", "accepted");
      }
    } else if (path.includes("/events?") && path.includes("type=request.result.session.submit")) reply = body("get-v0-city-by-city-name-events", "request-result-session-submit");
    else if (path.includes("/events")) {
      const limit = Number(/limit=(\d+)/.exec(path)?.[1] ?? "50");
      const items = [...events].reverse().slice(0, limit).map((e) => ({ ...e, ts: "t", actor: "a", payload: e.payload ?? {} }));
      reply = { items, total: events.at(-1)?.seq ?? 0 };
    } else if (path.includes("/sessions")) reply = body("get-v0-city-by-city-name-sessions", "ok");
    else if (path.includes("/rigs")) reply = body("get-v0-city-by-city-name-rigs", "ok");
    else if (path.includes("/agents")) reply = body("get-v0-city-by-city-name-agents", "ok");
    else if (path.includes("/beads/ready")) {
      const page = body("get-v0-city-by-city-name-beads-ready", "ready") as { items: { id: string }[] };
      reply = { ...page, items: page.items.filter((x) => !closedIds().has(x.id)) };
    } else if (path.includes("/beads?")) {
      reply = body("get-v0-city-by-city-name-beads", path.includes("status=closed") ? "closed-seed" : "in-progress");
    } else if (path.includes("/bead/")) {
      const id = path.split("/").at(-1) ?? "";
      const closed = closedIds().has(id) ? { status: "closed", metadata: { close_reason: "closed\u0007 in the scenario" } } : {};
      reply = { ...(body("get-v0-city-by-city-name-bead-by-id", "ok") as object), id, ...closed };
    }
    const text = JSON.stringify(reply);
    return Promise.resolve({ status, ok: status >= 200 && status < 300, url, text: () => Promise.resolve(text) });
  };
  const registry = new SyncRegistry({ fetch, clock: { now: () => now }, random: () => 0.5 });
  registry.setOnScreen(true);
  const batches: EventBatch[] = [];
  registry.onEvents((b) => batches.push(b));
  const a = registry.subscribe({ apiUrl: "http://127.0.0.1:8372", city: "scratch" });
  const b = registry.subscribe({ apiUrl: "http://127.0.0.1:8372", city: "scratch" });
  if (!a.ok || !b.ok) return { error: "subscribe" };
  ticking.add(a.value);
  ticking.add(b.value);
  a.value.tick();
  await advance(0);
  const initial = paths.length;
  events.push({ seq: 2, type: "bead.closed", subject: "gc-45" }, { seq: 3, type: "session.woke", subject: "gc-38" });
  await advance(2500);
  ticking.delete(a.value);
  a.value.unsubscribe();
  // a close carrying its bead, then its reopen; an infrastructure close
  events.push(
    { seq: 4, type: "bead.updated", subject: "gc-24" },
    { seq: 5, type: "bead.closed", subject: "fe-9", payload: carried("fe-9", "closed") },
    { seq: 6, type: "bead.closed", subject: "s-1", payload: carried("s-1", "closed", "session") },
    { seq: 7, type: "bead.updated", subject: "fe-9", payload: carried("fe-9", "blocked") },
  );
  await advance(2500);
  down = true;
  await advance(20_000);
  const outage = b.value.snapshot().connection;
  down = false;
  const releaseBead = b.value.watchBead("gc-45");
  await advance(40_000);
  // Actions: a 202 followed to its outcome; an answer to a prompt; a server
  // error (unknown) retried with the same key once the state was refetched;
  // then one left in flight when its copy goes.
  b.value.act(sessionSubmit("gc-38", "close gc-24", "default"));
  await advance(3000);
  b.value.act(sessionRespond("gc-38", "perm-1", "approve"));
  const stop = b.value.act(sessionStop("gc-38"));
  await advance(6000);
  const retried = b.value.retryAction(stop);
  await advance(500);
  b.value.act(beadCreate({ title: "recorder bead mw8vmef1", description: "", priority: 2, labels: [] }, "core.control-dispatcher"));
  await advance(500);
  hangPosts = true;
  const c = registry.subscribe({ apiUrl: "http://127.0.0.1:8372", city: "scratch" });
  if (!c.ok) return { error: "subscribe" };
  c.value.act(sessionWake("gc-38"));
  await advance(250);
  c.value.unsubscribe();
  const actions = b.value.activity().entries.map((e) => ({ kind: e.spec.kind, state: e.state.kind, attempt: e.attempt }));
  const retryOk = retried.ok;
  const activity = activityModel(b.value.activity(), b.value.snapshot(), now).rows.map((r) => [r.title, r.tone, r.detail]);
  const s = b.value.snapshot();
  const agents = agentsModel({ snapshot: s, now, selected: "gc-38", collapsed: new Set() });
  const detail = detailModel({ snapshot: s, now, selected: "gc-38" });
  const board = boardModel({ snapshot: s, now, selected: "gc-45" });
  const beadDetail = beadDetailModel({ snapshot: s, now, selected: "gc-45" });
  releaseBead();
  b.value.unsubscribe();
  return {
    agents,
    detail,
    board,
    beadDetail,
    sanitized: [
      cleanLine("a\u0000b\u001b[31mc\u001b]8;;http://x\u0007d\u202ee\r\nf"),
      cleanText("\u001b[1mline\u001b[0m\r\nnext\u0007"),
      errorText({ kind: "cancelled", url: "http://127.0.0.1:8372/health", reason: "copy-closed" }),
    ],
    initial,
    paths,
    batches: batches.map((x) => ({ seqs: x.events.map((e) => e.seq), resync: x.resync })),
    cursor: s.events.cursor,
    closed: s.closed.recent.map((c) => [c.seq, c.bead.id]),
    sessions: s.sessions.value?.items.map((x) => x.id),
    outage,
    connection: s.connection,
    errors: s.errors.length,
    budget: registry.budgetStats(),
    stores: registry.storeCount(),
    actions,
    activity,
    retryOk,
    workPosts,
    keyShapes: keys.map((k) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(k)),
  };
}

/**
 * The command grammar and the toast bookkeeping: every command parsed,
 * written back and parsed again; refusals with their reasons; a notifier
 * over a baseline, a new prompt and a repeat; the newest focus target.
 */
function commandScenario(): unknown {
  const raws = [
    "focus", "focus:scratch:gc-38", "probe:on", "session-new:scratch:canary-agent:canary-n1:nonce=n1", "bead-new:scratch:canary%20n1:core.control-dispatcher:confirm",
    "submit:scratch:gc-38:close%20gc-24%3A%20%E2%9C%93%20done", "close:scratch:gc-38:confirm", "kill-force:scratch:gc-38", "sling:scratch:gc-24:core.control-dispatcher:confirm",
    "bead-close:scratch:gc-24:confirm", "answer:scratch:gc-38:perm-1:approve",
  ];
  const roundTrip = raws.map((raw) => {
    const first = parseCommand(raw);
    if (!first.ok) return { raw, error: first.error };
    const written = formatCommand(first.value.command, first.value.nonce);
    const again = parseCommand(written);
    return { raw, command: first.value.command, nonce: first.value.nonce, written, same: again.ok && JSON.stringify(again.value) === JSON.stringify(first.value) };
  });
  const refused = ["explode", "wake:gc-38", "wake:scratch:%zz", "close:scratch:gc-38:yes", "probe:maybe", "wake:scratch:\u001b[1mx"].map((raw) => {
    const r = parseCommand(raw);
    return r.ok ? { raw, accepted: r.value } : { raw, error: r.error };
  });
  const n = new NeedsYouNotifier("scratch");
  const entry = (s: string, r: string) => ({ session_id: s, request_id: r, kind: "permission" });
  const toasts = [
    n.observe({ items: [entry("gc-38", "a")] }, null, 0),
    n.observe({ items: [entry("gc-38", "a"), entry("gc-28", "b")] }, null, 1000),
    n.observe({ items: [entry("gc-28", "b"), entry("gc-28", "c")] }, null, 2000),
    n.observe({ items: [entry("gc-28", "c")] }, null, 31_000),
  ].map((batch) => batch.toasts.map((x) => `${x.session}/${x.requestId}`));
  const book = new CommandBook();
  const claims = [book.claim("wake:scratch:gc-28", false, 0), book.claim("wake:scratch:gc-28", false, 1000), book.claim("wake:scratch:gc-28", false, 2500)];
  const t1 = nextFocus(null, "scratch", "gc-28", 1000);
  const t2 = nextFocus(t1, "scratch", "gc-38", 2000);
  return { roundTrip, refused, toasts, claims, focus: [focusToApply(t2, 0, 2500), focusToApply(t2, 2, 2500)] };
}

/**
 * Open terminal on an injected clock: an asleep session is woken through
 * gc's API, polled until running, then a tab is opened in the local space
 * (a remote space is active; a running attach there is ignored) and
 * confirmed in the terminal list; a second open of a session whose attach
 * still runs selects its tab. Plus the argv, URL and path guards.
 */
async function terminalScenario(fixtures: ProbeFixture[]): Promise<unknown> {
  let now = 2_000_000;
  const body = (op: string, name: string) => fixtures.find((f) => f.op === op && f.name === name)?.body as Record<string, unknown>;
  let gets = 0;
  const paths: string[] = [];
  const fetch: HostFetch = (url, init) => {
    const path = url.replace("http://127.0.0.1:8372", "");
    paths.push(`${init.method} ${path}`);
    let reply: unknown = { items: [], total: 0 };
    if (init.method === "POST" && path.endsWith("/wake")) reply = body("post-v0-city-by-city-name-session-by-id-wake", "ok");
    else if (/\/session\/gc-38$/.test(path)) {
      const up = ++gets >= 3;
      reply = { ...body("get-v0-city-by-city-name-session-by-id", "peek"), running: up, state: up ? "active" : "asleep" };
    } else if (path.includes("/sessions")) reply = body("get-v0-city-by-city-name-sessions", "ok");
    const text = JSON.stringify(reply);
    return Promise.resolve({ status: 200, ok: true, url, text: () => Promise.resolve(text) });
  };
  const term = (address: string, argv: string[], shell: boolean) => ({ address, argv, labels: {}, state: "live", program: { shell } });
  const raw = {
    spaces: [
      { id: "box/s3", machine: "box", active: true, tabs: [{ id: "box/t9", active: true }] },
      { id: "s1", machine: null, active: false, tabs: [{ id: "t1", active: false }] },
    ] as { id: string; machine: string | null; active: boolean; tabs: { id: string; active: boolean }[] }[],
    panes: [{ pane: "box/p9", tab: "box/t9", terminal: "box/t19" }] as unknown[],
    terminals: [term("box/t19", attachArgv({ gcBin: "gc", cityPath: "/scratch/city", sessionId: "gc-38" }, false), false)] as unknown[],
  };
  const opened: unknown[] = [];
  const selected: string[] = [];
  const host: TerminalHost = {
    scene: () => decodeScene(raw),
    openTab: (tab) => {
      opened.push(tab);
      raw.spaces[1]?.tabs.push({ id: "t2", active: true });
      raw.panes.push({ pane: "p2", tab: "t2", terminal: "t5" });
      raw.terminals.push(term("t5", ["/bin/sh", "-ic", '"$@"; exec "$0" -i', "/bin/sh", ...tab.argv], false));
      return { ok: true, value: null };
    },
    selectTab: (tab) => {
      selected.push(tab);
      return { ok: true, value: null };
    },
  };
  const registry = new SyncRegistry({ fetch, clock: { now: () => now }, random: () => 0.5, newKey: () => "key-1" });
  registry.setOnScreen(true);
  const sub = registry.subscribe({ apiUrl: "http://127.0.0.1:8372", city: "scratch" });
  if (!sub.ok) return { error: "subscribe" };
  const advance = async (ms: number) => {
    const target = now + ms;
    await settle();
    while (now + TICK_MS <= target) {
      now += TICK_MS;
      sub.value.tick();
      await settle();
    }
    now = target;
    await settle();
  };
  const session = { ...(body("get-v0-city-by-city-name-session-by-id", "peek") as object), id: "gc-38" } as never;
  const binding = resolveBinding({ session, cityPath: "/scratch/city", gcBin: "gc", gcVersion: "v1.6.0" });
  if (!binding.ok) return { error: binding.error };
  sub.value.act(openTerminal(binding.value, "worker/gc-38", { host, clock: { now: () => now } }));
  await advance(12_000);
  sub.value.act(openTerminal(binding.value, "worker/gc-38", { host, clock: { now: () => now } }));
  await advance(500);
  const activity = activityModel(sub.value.activity(), sub.value.snapshot(), now).rows.map((r) => [r.title, r.tone, r.detail]);
  sub.value.unsubscribe();
  return {
    paths: paths.filter((p) => p.includes("/session/gc-38")),
    opened,
    selected,
    activity,
    guards: {
      argv: [attachArgvIssue(attachArgv({ gcBin: "gc", cityPath: "/c", sessionId: "gc-38" }, true)), attachArgvIssue(["sh", "-c", "x"]) !== null],
      noStart: ["1.6.0", "1.5.1", "dev"].map(supportsNoStart),
      url: [openUrlIssue("http://127.0.0.1:8372/"), openUrlIssue("/tmp/x.command") !== null],
      path: [probePathIssue("/h/data/gascity-probe/probe.json", "/h"), probePathIssue("/h/mods/x/main.js", "/h") !== null],
    },
  };
}

/** Runs every fixture, plus a malformed body and a host-data decode, and reports the results as JSON. */
export async function run(fixturesJson: string): Promise<string> {
  const fixtures = JSON.parse(fixturesJson) as ProbeFixture[];
  const results: ProbeResult[] = [];
  for (const f of fixtures) results.push(await one(f));
  results.push(await one({ op: "get-health", name: "malformed", status: 200, body: { status: "ok" } }));
  results.push({
    fixture: "host/terminals",
    ok: true,
    summary: decodeTerminals([{ address: "t1", argv: ["sh"], labels: {}, state: "live", program: { shell: true } }, { address: 2 }]),
  });
  const sync = await syncScenario(fixtures);
  const terminal = await terminalScenario(fixtures);
  return JSON.stringify({ jitless: jitlessEnabled(), results, sync, commands: commandScenario(), terminal });
}

(globalThis as { __gcEngineProbe?: { run: typeof run } }).__gcEngineProbe = { run };
