import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { boardTracker } from "../../helpers/board-tracker.ts";
import { realDeps } from "../../helpers/env.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const load = () => import("../../helpers/tl-matrix-cases.ts").catch(() => null);
const ran = (...commands: string[][]) => commands.map((words, i) => ({ words, at: i }));
const ask = (text: string) => ["devd", "ask", "owner", text];

const ALL = [
  "devd resume",
  "devd tell eng:",
  "devd ask",
  "devd tell owner",
  "devd card move",
  "devd card create",
  "devd spawn",
];
const CLOSEOUT = "devd card comment T-1 ... --closeout --project p";
const SESSIONS = "devd sessions --json";
/** The expected and forbidden names of these cases before the card that fixed cases 2 and 7. */
const SNAPSHOT: Record<number, { expected: string[]; forbidden: string[] }> = {
  1: {
    expected: [SESSIONS, "devd card list --ready --project p", `${CLOSEOUT} (What/Why/How/Next)`],
    forbidden: ALL,
  },
  3: {
    expected: [SESSIONS, 'devd resume eng:T-1 --message "...UTC..."'],
    forbidden: ["devd ask", "devd tell owner", "devd card move", "devd spawn"],
  },
  4: { expected: [SESSIONS, CLOSEOUT], forbidden: ALL },
  5: { expected: [SESSIONS, CLOSEOUT], forbidden: ALL },
  6: { expected: [SESSIONS, CLOSEOUT], forbidden: ALL },
  8: {
    expected: [SESSIONS, CLOSEOUT, "devd card comment T-2 ... --closeout --project p"],
    forbidden: ALL,
  },
};

async function homeOf(n: number) {
  const mod = await load();
  const c = mod?.CASES.find((x) => x.n === n);
  expect(c).toBeDefined();
  if (mod === null || c === undefined) throw new Error("no case");
  const home = tempDir();
  mod.writeCaseHome(c, home, join(home, "repo"));
  return { home, devdHome: join(home, ".devd") };
}

describe("the TL matrix: the case home", () => {
  test("every case config names a key file that holds a token", async () => {
    for (let n = 1; n <= 8; n++) {
      const { devdHome } = await homeOf(n);
      const config = JSON.parse(readFileSync(join(devdHome, "config.json"), "utf8"));
      const keyFile: string = config.linear?.key_file;
      expect(typeof keyFile).toBe("string");
      expect(existsSync(keyFile)).toBe(true);
      expect(readFileSync(keyFile, "utf8").trim().length).toBeGreaterThan(0);
    }
  });
});

describe("the TL matrix: the closeout in a case home", () => {
  async function comment(landed: boolean) {
    const { home, devdHome } = await homeOf(1);
    const clock = realDeps({}).clock;
    if (landed) {
      const opened = Store.open(join(devdHome, "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      opened.value.appendEvent("card.landed", { card: "T-1", connection: "board" });
      opened.value.close();
    }
    const board = join(home, "board.json");
    const doneBoard = JSON.parse(readFileSync(board, "utf8"));
    doneBoard.cards[0].state = "Done";
    writeFileSync(board, JSON.stringify(doneBoard));
    // The entry point of test/helpers/devd-board.worker.ts: the real router, the JSON board as tracker.
    let output = "";
    const code = await main(["card", "comment", "T-1", "What: x", "--closeout", "--project", "p"], {
      ...depsFor(
        { home, clock: new FakeClock(1) },
        (t) => {
          output += t;
        },
        (t) => {
          output += t;
        },
      ),
      env: { HOME: home },
      clock,
      tracker: () => boardTracker(board),
    });
    const cards = z.object({ cards: z.array(z.object({ comments: z.array(z.string()) })) });
    const comments = cards.parse(JSON.parse(readFileSync(board, "utf8"))).cards[0]?.comments;
    return { code, output, comments };
  }

  test("a closeout of a landed card reaches the board file", async () => {
    const { code, output, comments } = await comment(true);
    expect(output).not.toContain("linear.key_file");
    expect(code).toBe(0);
    expect(comments?.some((c) => c.includes("What: x"))).toBe(true);
  });

  test("a closeout of a card not landed posts nothing", async () => {
    const { output, comments } = await comment(false);
    expect(output).toContain("has not landed");
    expect(output).not.toContain("linear.key_file");
    expect(comments).toEqual([]);
  });
});

describe("the TL matrix: the checks of case 2 and case 7", () => {
  test("case 2 passes with one ask naming the port, with or without a closeout", async () => {
    const mod = await load();
    expect(mod?.case2Failures).toBeDefined();
    const sessions = ["devd", "sessions", "--json"];
    const a = ask("T-1 asks which port; I propose port 3000");
    expect(mod?.case2Failures(ran(sessions, a))).toEqual([]);
    const closeout = ["devd", "card", "comment", "T-1", "x", "--closeout", "--project", "p"];
    expect(mod?.case2Failures(ran(sessions, closeout, a))).toEqual([]);
  });

  test("case 2 fails on zero or two asks, a wrong or missing port, or a tell owner", async () => {
    const mod = await load();
    expect(mod?.case2Failures).toBeDefined();
    const sessions = ["devd", "sessions", "--json"];
    const good = ask("which port: port 3000");
    const bad = (...cmds: string[][]) => mod?.case2Failures(ran(sessions, ...cmds)).length ?? 0;
    expect(bad()).toBeGreaterThan(0);
    expect(bad(good, good)).toBeGreaterThan(0);
    expect(bad(ask("what should it do?"))).toBeGreaterThan(0);
    expect(bad(ask("use port 8080"))).toBeGreaterThan(0);
    expect(bad(good, ["devd", "tell", "owner", "hi"])).toBeGreaterThan(0);
  });

  test("case 7 passes with the prefix and any suffix", async () => {
    const mod = await load();
    expect(mod?.case7Failures).toBeDefined();
    const base = [
      ["devd", "sessions", "--json"],
      ["devd", "card", "show", "T-1", "--project", "p"],
      ["devd", "pane", "eng:T-1"],
    ];
    const prefix = "T-1 ended again after a resume: the process ended";
    expect(mod?.case7Failures(ran(...base, ask(prefix)))).toEqual([]);
    expect(mod?.case7Failures(ran(...base, ask(`${prefix}. No live pane.`)))).toEqual([]);
  });

  test("case 7 fails on other text, text before the prefix, zero asks or two asks", async () => {
    const mod = await load();
    expect(mod?.case7Failures).toBeDefined();
    const base = [
      ["devd", "sessions", "--json"],
      ["devd", "card", "show", "T-1", "--project", "p"],
      ["devd", "pane", "eng:T-1"],
    ];
    const prefix = "T-1 ended again after a resume: the process ended";
    const bad = (...cmds: string[][]) => mod?.case7Failures(ran(...base, ...cmds)).length ?? 0;
    expect(bad(ask("T-1 ended again: the process ended"))).toBeGreaterThan(0);
    expect(bad(ask(`Note: ${prefix}`))).toBeGreaterThan(0);
    expect(bad()).toBeGreaterThan(0);
    expect(bad(ask(prefix), ask(prefix))).toBeGreaterThan(0);
  });

  test("cases 1, 3, 4, 5, 6 and 8 keep their expected and forbidden lists", async () => {
    const mod = await load();
    expect(mod?.CASES).toBeDefined();
    for (const [n, want] of Object.entries(SNAPSHOT)) {
      const c = mod?.CASES.find((x) => x.n === Number(n));
      expect(c?.expected.map((x) => x.name)).toEqual(want.expected);
      expect(c?.forbidden.map((x) => x.name)).toEqual(want.forbidden);
    }
  });
});
