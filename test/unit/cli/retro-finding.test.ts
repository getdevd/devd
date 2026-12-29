/** `devd retro finding add`: a retro session stores at most 3 findings a run, each large enough. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { findingSizeRefusal } from "../../../src/core/gap.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { END, patternFixture } from "../../fixtures/retro/patterns.ts";
import { loadPatternFixture } from "../../helpers/pattern-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Ids of the fixture's patterns, each above a number of the size rule.
const P1 = "9a7fcba54bf1"; // 62.5 gate hours
const P2 = "ad45f57a7d1a"; // 34.7 gate hours
const P3 = "9e4b0cbc2869"; // 31.1 gate hours
const P4 = "36d3c762b7e3"; // 81 messages
const P5 = "6693a8e62ff2"; // 64 messages
const P6 = "20e0b65efb6c"; // 11280 session minutes
const SMALL = "c12b6da7416c"; // 17 messages
const SKIP = "c16c872e66e6"; // 1.5 idle slot-hours

function world() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const db = join(dir, ".devd", "devd.db");
  const store = loadPatternFixture(db, patternFixture());
  const sessions: [string, string, "retro" | "engineer" | "em"][] = [
    ["r1", "retro:2026-12-09", "retro"],
    ["e1", "eng:MOX-1", "engineer"],
    ["m1", "em1", "em"],
  ];
  for (const [id, name, role] of sessions)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  store.close();
  const cli = async (argv: string[], session = "r1") => {
    let out = "";
    let err = "";
    const no = (what: string) => () => {
      throw new Error(what);
    };
    const deps: CliDeps = {
      clock: new FakeClock(END),
      env: { HOME: dir, DEVD_SESSION_ID: session, DEVD_SESSION_SECRET: "s" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: no("tracker"),
      reviewer: no("reviewer"),
      verifyResults: no("verify"),
      runner: no("session"),
      git: no("git"),
      codeHost: no("ship"),
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  const rows = () => {
    const o = Store.open(db, new FakeClock(END));
    if (!o.ok) throw new Error("store");
    try {
      return { gaps: o.value.listGaps(), changes: o.value.gapChanges() };
    } finally {
      o.value.close();
    }
  };
  const add = (name: string, shapes: string[], session = "r1") =>
    cli(
      [
        "retro",
        "finding",
        "add",
        name,
        "--shapes",
        shapes.join(","),
        "--cause",
        "the wait is left to the session",
        "--fix",
        "move the wait into code",
      ],
      session,
    );
  return { cli, rows, add, dir };
}

describe("devd retro finding add", () => {
  test("stores up to 3 findings, joins repeats, and refuses the rest", async () => {
    const w = world();
    const a = await w.add("wait-left-to-session", [P1, P2]);
    expect(a.code).toBe(0);
    const [rowA] = w.rows().gaps;
    expect(rowA?.cause_kind).toBe("pattern");
    expect(rowA?.state).toBe("open");
    expect(rowA?.finding?.shapes).toEqual([P1, P2]);
    expect(rowA?.finding?.cost.gate_hours).toBeCloseTo(97.2);
    expect(rowA?.finding?.fix).toBe("move the wait into code");

    const again = await w.add("other-name", [P2, P3]);
    expect(again.code).toBe(0);
    expect(again.out).toContain(`already in finding ${rowA?.id}`);
    expect(w.rows().gaps).toHaveLength(1);
    expect(w.rows().changes.filter((c) => c.gap_id === rowA?.id)).toHaveLength(1);
    expect(w.rows().changes[0]?.detail.cost).toBeDefined();

    const unknown = await w.add("unknown-shape", ["nope"]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toContain("not in today's pattern list");
    expect(w.rows().gaps).toHaveLength(1);

    expect((await w.add("b-name", [P4])).code).toBe(0);
    expect((await w.add("c-name", [P5])).code).toBe(0);
    expect(w.rows().gaps).toHaveLength(3);
    const sixth = await w.add("d-name", [P6]);
    expect(sixth.code).not.toBe(0);
    expect(sixth.err).toContain("limit");
    expect(w.rows().gaps).toHaveLength(3);
  });

  test("refuses a finding below every number, another session and a pattern need", async () => {
    const w = world();
    const small = await w.add("small", [SMALL]);
    expect(small.code).not.toBe(0);
    expect(small.err).toContain("below the size of a finding");
    expect((await w.add("skips", [SKIP])).err).toContain("below the size of a finding");
    const other = await w.add("x", [P1], "e1");
    expect(other.code).not.toBe(0);
    expect(other.err).toContain("retro:*");
    const need = await w.cli(
      ["owner-need", "add", "MOX-1", "x", "--kind", "pattern", "--resource", "y"],
      "e1",
    );
    expect(need.code).not.toBe(0);
    expect(w.rows().gaps).toHaveLength(0);
  });

  test("a finding of 19 messages is below the size and one of 20 is not", () => {
    const messages = (n: number) => [{ count: n, costs: { messages: n } }];
    expect(findingSizeRefusal(messages(19))).toContain("below the size of a finding");
    expect(findingSizeRefusal(messages(20))).toBeNull();
    expect(findingSizeRefusal([{ count: 50, costs: {} }])).toBeNull();
    expect(findingSizeRefusal([{ count: 49, costs: {} }])).not.toBeNull();
    expect(findingSizeRefusal([{ count: 400, costs: { idle_slot_hours: 3.9 } }])).not.toBeNull();
  });

  test("an EM session cannot answer a finding without an owner prompt", async () => {
    const w = world();
    await w.add("wait-left-to-session", [P1]);
    const id = w.rows().gaps[0]?.id ?? 0;
    const o = Store.open(join(w.dir, ".devd", "devd.db"), new FakeClock(END));
    if (!o.ok) throw new Error("store");
    const [stored] = o.value.listGaps();
    if (stored === undefined) throw new Error("no finding");
    o.value.saveGap({ ...stored, state: "reported" });
    o.value.close();
    const refused = await w.cli(["gap", "approve", String(id)], "m1");
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("--owner-prompt");
    expect(w.rows().gaps[0]?.state).toBe("reported");
  });
});
