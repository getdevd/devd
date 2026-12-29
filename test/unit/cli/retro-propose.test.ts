/** `devd retro propose` and `devd metrics slow-loop`. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 11, 10, 10);
const SOLVER = "retro:2026-12-10-p1";

function world() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const db = join(dir, ".devd", "devd.db");
  const opened = Store.open(db, new FakeClock(NOW));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const rows: [string, string, "retro" | "engineer"][] = [
    ["r1", SOLVER, "retro"],
    ["r2", "retro:2026-12-10", "retro"],
    ["e1", "eng:A-1", "engineer"],
  ];
  for (const [id, name, role] of rows)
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
  const problem = store.appendEvent("retro.problem", { measure: "none_turns", end: "x" });
  store.appendEvent("retro.solver-start", {
    problem,
    session: SOLVER,
    date: "2026-12-10",
    round: 1,
  });
  store.close();
  const file = join(dir, "proposal.md");
  writeFileSync(file, "Skip the empty wake\n\n## Goal\nA TL wakes only for a message.\n");
  const cli = async (argv: string[], session = "r1") => {
    let out = "";
    let err = "";
    const no = (what: string) => () => {
      throw new Error(what);
    };
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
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
  const proposals = () => {
    const o = Store.open(db, new FakeClock(NOW));
    if (!o.ok) throw new Error("store");
    try {
      return o.value.eventsOfKind("retro.proposal");
    } finally {
      o.value.close();
    }
  };
  return { cli, proposals, problem, file, dir };
}

describe("devd retro propose", () => {
  test("the solver of the problem stores its proposal", async () => {
    const w = world();
    const r = await w.cli([
      "retro",
      "propose",
      "--problem",
      String(w.problem),
      "--file",
      w.file,
      "--type",
      "tactical",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(w.proposals()).toHaveLength(1);
    expect(w.proposals()[0]?.data).toMatchObject({
      problem: w.problem,
      type: "tactical",
      by: SOLVER,
    });
  });

  test("another session, another problem, a bad type and a bad file are refused", async () => {
    const w = world();
    const args = (over: Record<string, string> = {}) => [
      "retro",
      "propose",
      "--problem",
      over.problem ?? String(w.problem),
      "--file",
      over.file ?? w.file,
      "--type",
      over.type ?? "tactical",
    ];
    expect((await w.cli(args(), "e1")).code).not.toBe(0);
    expect((await w.cli(args(), "r2")).code).not.toBe(0);
    expect((await w.cli(args({ problem: "999" }))).code).not.toBe(0);
    expect((await w.cli(args({ type: "other" }))).code).not.toBe(0);
    expect((await w.cli(args({ file: join(w.dir, "none.md") }))).code).not.toBe(0);
    const one = join(w.dir, "one.md");
    writeFileSync(one, "Only a title\n");
    expect((await w.cli(args({ file: one }))).code).not.toBe(0);
    expect(w.proposals()).toHaveLength(0);
  });
});

describe("devd metrics slow-loop", () => {
  test("prints the nine measures as JSON for a given end", async () => {
    const w = world();
    const r = await w.cli(
      ["metrics", "slow-loop", "--end", "2026-12-10T10:00:00Z", "--json"],
      "e1",
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed.end).toBe("2026-12-10T10:00:00.000Z");
    expect(parsed.measures).toHaveLength(9);
    expect(parsed.measures.every((m: { value: unknown }) => m.value === "not judged")).toBe(true);
  });

  test("prints lines without --json, and refuses a bad end", async () => {
    const w = world();
    const text = await w.cli(["metrics", "slow-loop"], "e1");
    expect(text.code).toBe(0);
    expect(text.out).toContain("not judged");
    expect((await w.cli(["metrics", "slow-loop", "--end", "yesterday"], "e1")).code).not.toBe(0);
  });
});
