import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { automaticPolicy } from "../../../src/sessions/automatic-admission.ts";
import { probeRefOf } from "../../../src/sessions/ref.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function world(tick: Record<string, unknown> | undefined) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      projects: { p: { repo: home, connection: "c" } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: { ready: "T", in_progress: "P", in_review: "R", done: "D" },
        },
      },
      ...(tick ? { tick } : {}),
    }),
  );
  const opened = Store.open(join(home, "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = addLiveTl(store, ["p"], NOW);
  const row = store.newestSessionNamed("tl:p");
  if (row === null) throw new Error("no TL");
  const ref = probeRefOf(row, store);
  const attempt = {
    sessionId: row.session_id,
    machine: row.machine,
    runtime: row.runtime,
    handle: row.handle,
    startedAtMs: ref.startedAtMs ?? 0,
    attemptHash: ref.attemptHash ?? "",
  };
  const admit = (verifier: boolean) =>
    automaticPolicy(
      { project: "p", attempt, remainingMs: () => 5_000, ...(verifier ? { verifier } : {}) },
      { HOME: home },
      store,
      () => runner,
      { signal: new AbortController().signal, timeoutMs: 400 },
    );
  return { admit };
}

describe("automatic admission with tick.auto_spawn false", () => {
  test("admits the verifier spawn", async () => {
    expect((await world({ auto_spawn: false }).admit(true)).ok).toBe(true);
  });
  test("refuses the fill of a ready card", async () => {
    const res = await world({ auto_spawn: false }).admit(false);
    expect(res.ok).toBe(false);
  });
  test("admits both when tick.auto_spawn is true", async () => {
    const w = world({ auto_spawn: true });
    expect((await w.admit(true)).ok).toBe(true);
    expect((await w.admit(false)).ok).toBe(true);
  });
});
