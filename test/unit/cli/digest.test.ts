/** `devd digest` always prints and writes nothing; the role sends its output unchanged. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { openMissingNeedBlockers } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { DIGEST_TEXT } from "../../../src/tick/em-digest.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 11, 8, 19, 40);

function world() {
  const clock = new FakeClock(NOW);
  const home = homeWith({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "t",
        api_key_env: "KEY",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
  });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("FRX-2056"),
    title: "finished",
    state_id: "s",
    state_name: "Done",
    url: "u",
    refreshed_at: 1,
  });
  store.appendEvent("owner_need.added", {
    card: "FRX-2056",
    what: "accept it",
    env: null,
    machine: "hq",
    project: null,
    by: "ops",
  });
  openMissingNeedBlockers(store);
  const count = () => store.eventsOfKind("digest.sent", "owner_need.closed").length;
  const run = async (args: string[]) => {
    let out = "";
    let err = "";
    const deps = depsFor(
      { home, clock, cwd: tempDir() },
      (t) => {
        out += t;
      },
      (t) => {
        err += t;
      },
    );
    const code = await main(["digest", ...args], deps);
    return { code, out, err };
  };
  return { store, run, count };
}

describe("devd digest", () => {
  test("prints the same block twice and writes nothing", async () => {
    const w = world();
    const a = await w.run([]);
    const b = await w.run([]);
    expect(a.code).toBe(0);
    expect(a.out).toBe(b.out);
    expect(a.out.split("\n")[0]).toBe("FYI: Digest 19:40 UTC — nothing needs you.");
    expect(a.out.trimEnd().split("\n")).toEqual([
      "FYI: Digest 19:40 UTC — nothing needs you.",
      "Moved: nothing.",
      "Stuck: nothing.",
      "You: nothing.",
      "Spend today: 0.00 USD; no card landed (24 h)",
    ]);
    expect(w.count()).toBe(0);
  });

  test("--json prints the same facts twice, with changed set, and writes nothing", async () => {
    const w = world();
    const a = await w.run(["--json"]);
    const b = await w.run(["--json"]);
    expect(a.code).toBe(0);
    expect(a.out).toBe(b.out);
    const json = JSON.parse(a.out);
    expect(json.changed).toBe(true);
    expect(json.you).toEqual([]);
    expect(json.verdict).toBe("FYI: Digest 19:40 UTC — nothing needs you.");
    expect(Object.keys(json)).toEqual([
      "since",
      "changed",
      "verdict",
      "moved",
      "stuck",
      "you",
      "spend",
      "usage",
    ]);
    expect(w.count()).toBe(0);
  });

  test("an unknown flag is refused", async () => {
    expect((await world().run(["--nope"])).code).not.toBe(0);
  });
});

describe("the role sends the block unchanged", () => {
  const prompt = (operator: boolean) =>
    readFileSync(
      writeRolePrompt(join(tempDir("digest-role-"), "p"), "em", "ask", "engineer", operator),
      "utf8",
    );

  test("with the operator on, the prompt names devd digest", () => {
    const on = prompt(true);
    expect(on).toContain("devd digest");
    expect(on).not.toContain("Landed: <name, then id>");
  });

  test("with the operator on or off, a digest: message is sent unchanged", () => {
    for (const operator of [true, false]) {
      const text = prompt(operator);
      expect(text).toContain("`digest:` message");
      expect(text).toContain("unchanged");
      expect(text).not.toContain("in your own voice");
      expect(text).not.toContain("with both numbers as written");
    }
  });

  test("DIGEST_TEXT gives the block and does not tell the model to run the command", () => {
    expect(DIGEST_TEXT).toContain("send the block below");
    expect(DIGEST_TEXT).not.toContain("run devd digest");
  });
});
