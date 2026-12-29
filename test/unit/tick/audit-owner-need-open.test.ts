/** An owner need unmet for 30 minutes is an `owner-need-open` message to the EM. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const EM = "00000000-0000-4000-8000-0000000000b1";
const reply = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

class Quiet extends StubRunner {
  override async pane() {
    return ok("quiet");
  }
  override async idle() {
    return ok(0);
  }
}

/** A temporary HOME holding a store with an EM and the given needs, each `[card, text, age in minutes]`. */
function world(needs: [string, string, number][]) {
  const clock = new FakeClock(START - 40 * MIN);
  const home = homeWith({
    claude_model: "m",
    projects: { p: { repo: "/r/p" } },
  });
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START - 40 * MIN,
  });
  const ids: number[] = [];
  for (const [card, what, age] of [...needs].sort((a, b) => b[2] - a[2])) {
    clock.advance(START - age * MIN - clock.now());
    ids.push(addOwnerNeed(store, { card, what, env: null, machine: "hq", project: null, by: "e" }));
  }
  clock.advance(START - clock.now());
  const deps: CliDeps = {
    ...depsFor(
      { home, clock, cwd: tempDir() },
      () => {},
      () => {},
    ),
    runner: () => new Quiet(),
    tick: {
      seams: {
        scan: async () => reply(JSON.stringify({ rows: [] })),
        raiseCap: async () => reply(""),
        spawn: async () => reply(""),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
      },
    },
  };
  return { clock, path, store, ids, deps };
}

const toEm = (store: Store) => store.messagesOf(["em"]).map((m) => m.text);

describe("owner need open", () => {
  test("the older need is raised once, the younger is not, a met need stops it", async () => {
    const w = world([
      ["A-1", "approve the staging spend", 31],
      ["A-2", "give the young key", 10],
    ]);
    const life: LifecycleDeps = {
      store: w.store,
      clock: w.clock,
      runner: new Quiet(),
      lockDir: join(tempDir(), "locks"),
      rolesDir: join(tempDir(), "roles"),
    };
    const config = { machines: { hq: { slots: 1 } }, projects: { p: { repo: "/r/p" } } };
    await tickPass(w.deps, config, life, main);
    const sent = toEm(w.store).filter((t) => t.includes("owner-need-open"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("A-1");
    expect(sent[0]).toContain("31 minutes");
    expect(sent[0]).toContain("approve the staging spend");
    expect(sent[0]).not.toContain("A-2");
    await tickPass(w.deps, config, life, main);
    expect(toEm(w.store).filter((t) => t.includes("owner-need-open"))).toHaveLength(1);
    meetOwnerNeed(w.store, w.ids[0] ?? 0, "owner");
    await tickPass(w.deps, config, life, main);
    expect(toEm(w.store).filter((t) => t.includes("owner-need-open"))).toHaveLength(1);
    expect(w.store.auditSent(`owner-need-open:${w.ids[0]}`)).toBeNull();
  });

  test("the real devd tick sends one message with the need text", async () => {
    const w = world([["A-3", "run the Mac proof", 31]]);
    expect(toEm(w.store)).toEqual([]);
    w.store.close();
    await main(["tick"], w.deps);
    const after = Store.open(w.path, w.clock);
    if (!after.ok) throw new Error("store");
    const sent = toEm(after.value).filter((t) => t.includes("owner-need-open"));
    after.value.close();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("run the Mac proof");
  });

  test("under a reported gap a credential request is not raised or listed; a human-action request is", async () => {
    const w = world([]);
    const add = (card: string, kind: string, resource: string) =>
      addOwnerNeed(w.store, {
        card,
        what: `need of ${card}`,
        env: null,
        machine: "hq",
        project: null,
        by: "e",
        kind,
        resource,
      });
    w.clock.advance(-40 * MIN);
    for (const card of ["A-1", "B-1"]) add(card, "credential", "key");
    for (const card of ["A-2", "B-2"]) add(card, "human-action", "comment");
    w.clock.advance(40 * MIN);
    const config = { machines: { hq: { slots: 1 } }, projects: { p: { repo: "/r/p" } } };
    gapStep(w.store, config, w.clock.now());
    expect(w.store.listGaps().map((g) => g.state)).toEqual(["reported", "reported"]);
    add("C-1", "credential", "key");
    add("C-2", "human-action", "comment");
    w.clock.advance(31 * MIN);
    const life: LifecycleDeps = {
      store: w.store,
      clock: w.clock,
      runner: new Quiet(),
      lockDir: join(tempDir(), "locks"),
      rolesDir: join(tempDir(), "roles"),
    };
    await tickPass(w.deps, config, life, main);
    const text = toEm(w.store).join("\n");
    expect(text).toContain("owner-need-open");
    for (const card of ["A-2", "B-2", "C-2"]) expect(text).toContain(`need of ${card}`);
    for (const card of ["A-1", "B-1", "C-1"]) expect(text).not.toContain(`need of ${card}`);
  });
});
