// The TerminalBinding seam (src/terminal/binding.ts): how a session's
// terminal is shown. Today the only binding is an attach tab; its ids and
// paths come from gc (the session list and /v0/cities), validated before any
// argv is built.

import { describe, expect, test } from "bun:test";
import { resolveBinding } from "../../../src/terminal/binding.ts";
import type * as T from "../../../src/gc/types.gen.ts";
import { fixtureBody } from "../sync/fakes.ts";

const SESSION = fixtureBody("get-v0-city-by-city-name-session-by-id", "peek") as T.SessionResponse;
const INPUT = { session: SESSION, cityPath: "/scratch/city", gcBin: "gc", gcVersion: "dev" };

describe("resolveBinding", () => {
  test("an attach tab for gc's session id and city path", () => {
    expect(resolveBinding(INPUT)).toEqual({
      ok: true, value: { kind: "attach-tab", target: { gcBin: "gc", cityPath: "/scratch/city", sessionId: SESSION.id }, noStart: false },
    });
  });

  test("--no-start once gc is new enough", () => {
    const r = resolveBinding({ ...INPUT, gcVersion: "1.6.0" });
    expect(r.ok && r.value.noStart).toBe(true);
  });

  test("refused for an id, path or gc program that could not go into an argv", () => {
    expect(resolveBinding({ ...INPUT, session: { ...SESSION, id: "-x" } }).ok).toBe(false);
    expect(resolveBinding({ ...INPUT, cityPath: "relative/city" }).ok).toBe(false);
    expect(resolveBinding({ ...INPUT, gcBin: "/bin/sh" }).ok).toBe(false);
  });
});
