/**
 * The real CLI in a temporary home with a fake tracker: `devd tick` names the missing fields of a
 * backlog card to the TL, a TL cannot park such a card, and an owner need holds it until it is met.
 * The text of each named card is saved to `m3122-gaps.txt` in the home and checked against the gaps
 * of its pass.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { clearAlarm } from "../../../src/core/alarm.ts";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { parseDecided } from "../../../src/core/card-sections.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { repoLines } from "../../../src/core/repositories.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const NAMED = "named to the lead: awaits spec review and promotion to ready";
const CRITERIA = "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n";
const DECIDED = "## Decided\n\nD1 | scope: any | topic: t | reason: r\n";
const BAD_DECIDED = "## Decided\n\nnot an entry\n";
const NO_REPO = "repo: project p needs --repo (a, b)";
const NO_CRITERIA = "no numbered acceptance criteria";

function configOf(floor: number, keys: string[]) {
  const repos = Object.fromEntries(keys.map((k) => [k, { path: `/${k}` }]));
  const onWorker = Object.fromEntries(keys.map((k) => [k, [`/w1/${k}`]]));
  return {
    claude_model: "claude-opus-5-5",
    tick: { ready_floor: floor },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 20, ssh: { host: "w1", user: "u", key: "/k" }, repos: onWorker },
    },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/repo/p", connection: "c", repos } },
  };
}

const Cards = z.array(z.object({ card: z.string(), disposition: z.string(), reason: z.string() }));

/** A temporary home with a TL, an EM, a fake tracker and the project p with the given repo keys. */
function setup(floor: number, keys: string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(configOf(floor, keys)));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const sessions: [string, "tl" | "em"][] = [
    ["tl", "tl"],
    ["em", "em"],
  ];
  for (const [name, role] of sessions)
    opened.value.insertSession({
      session_id: `id-${name}`,
      name: role === "tl" ? "tl:p" : "em",
      role,
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW - 600_000,
    });
  opened.value.setIdleSince("id-tl", NOW - 120_000);
  opened.value.close();
  const raw = new Database(join(home, ".devd", "devd.db"), { strict: true });
  raw.run("UPDATE sessions SET secret_hash = ?", [hashSessionSecret("test-secret")]);
  raw.close();
  const tracker = new FakeTracker([
    { id: "s-back", name: "Backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: tracker });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const devd = async (who: string | null, ...args: string[]) => {
    const out: string[] = [];
    const session =
      who === null ? {} : { DEVD_SESSION_ID: `id-${who}`, DEVD_SESSION_SECRET: "test-secret" };
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key", ...session },
      cwd: "/nonexistent",
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      transport: new FakeTransport([]),
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      },
    };
    const code = await main(args, deps);
    return { code, text: out.join("\n") };
  };
  const read = <T>(body: (st: Store) => T): T => {
    const st = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!st.ok) throw new Error(st.error.kind);
    try {
      return body(st.value);
    } finally {
      st.value.close();
    }
  };
  const passes: Record<string, { cards: z.infer<typeof Cards>; entry: (id: string) => string }> =
    {};
  /** Runs one pass; saves the text of each card the message names, before any later edit. */
  const tick = async (pass: string) => {
    clock.advance(31 * 60_000);
    // Each pass is a new ready-low state here: the test is about what a message names, not about
    // when one is sent, so the state of the last message ends before the pass.
    read((st) => clearAlarm(st, "ready-low", "p"));
    expect((await devd(null, "tick")).code).toBe(0);
    const message = read((st) => st.pendingMessages(["tl:p"]).at(-1)?.text ?? "");
    const events = read((st) => st.eventsOfKind("readylow.disposition"));
    const cards = Cards.parse(events.at(-1)?.data.cards ?? []);
    const listed = message.split("Groom in this order: ")[1]?.split(". Park each")[0] ?? "";
    for (const id of new Set([...listed.matchAll(/\bA-\d+\b/g)].map((m) => m[0]))) {
      const shown = await devd(null, "card", "show", id, "--body", "--project", "p");
      expect(shown.code).toBe(0);
      writeFileSync(join(home, "m3122-gaps.txt"), `== ${id} ${pass}\n${shown.text}\n`, {
        flag: "a",
      });
    }
    const result = {
      message,
      cards,
      of: (id: string) => cards.find((c) => c.card === id),
      /** The missing-field text of the card's entry in the message; "" for an entry with none. */
      entry: (id: string) => {
        const m = new RegExp(`\\b${id}\\b( \\(missing: ((?:[^()]|\\([^)]*\\))*)\\))?`).exec(listed);
        expect(m).not.toBeNull();
        return m?.[2] ?? "";
      },
    };
    passes[pass] = result;
    return result;
  };
  const park = (who: string | null, id: string, ...extra: string[]) =>
    devd(who, "card", "park", id, "--reason", "test", "--project", "p", ...extra);
  const parkEvents = () =>
    read((st) => st.eventsOfKind("card.parked").map((e) => `${e.data.card}:${e.data.by}`));
  return { home, tracker, devd, read, tick, park, parkEvents, passes, clock };
}

/** The gaps of a saved card text by the rules of the card, for a project with repos a and b. */
function derive(text: string, stored: string[], prior: string | null): string[] {
  const lines = repoLines(text);
  const keys = stored.length > 0 ? stored : prior !== null ? [prior] : lines;
  const gaps: string[] = [];
  const unknown = keys.find((k) => k !== "a" && k !== "b");
  if (keys.length === 0) gaps.push(NO_REPO);
  else if (unknown !== undefined) gaps.push(`repo: no repository ${unknown} in project p`);
  const criteria = readCriteria(text);
  if (!criteria.ok) gaps.push(`malformed criterion record, line ${criteria.error.line}`);
  else if (criteria.value.length === 0) gaps.push(NO_CRITERIA);
  const decided = parseDecided(text);
  if (!decided.ok) gaps.push("malformed Decided section");
  return gaps;
}

const STORED: Record<string, string[]> = { "A-7": ["a"], "A-9": ["a"] };
const PRIOR: Record<string, string> = { "A-8": "a", "A-10": "a" };

const sameGaps = (found: string, expected: string[]) => {
  const parts = expected.length;
  for (const gap of expected) expect(found).toContain(gap.split(", line")[0] ?? gap);
  expect(parts).toBeGreaterThan(0);
};

type World = ReturnType<typeof setup>;
type Pass = Awaited<ReturnType<World["tick"]>>;

async function seed(w: World) {
  const put = (id: string, text: string) =>
    w.tracker.put(id, "Backlog", id, `Note for ${id}.\n\n${text}`);
  put("A-1", "Do it.");
  put("A-2", `Repo: a\n\n${DECIDED}`);
  put("A-3", `Repo: c\n\n${CRITERIA}`);
  put(
    "A-4",
    "Repo: a\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check the start\n2a. Check the result\n",
  );
  put("A-5", `Repo: a\n\n${BAD_DECIDED}\n${CRITERIA}`);
  put("A-6", `Repo: c\n\n${BAD_DECIDED}\n## Acceptance criteria\n\n2a. Check the result\n`);
  put("A-7", CRITERIA);
  put("A-8", CRITERIA);
  put("A-9", `Repo: b\n\n${CRITERIA}`);
  put("A-10", `Repo: b\n\n${CRITERIA}`);
  put("A-11", `Repo: a\n\n${DECIDED}\n${CRITERIA}`);
  w.read((st) => {
    for (const card of ["A-7", "A-9"])
      expect(st.setCardRepos(card, [{ repo_key: "a", clone_root: "/a" }]).ok).toBe(true);
    for (const card of ["A-8", "A-10"])
      st.insertSession({
        session_id: `prior-${card}`,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "w1",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "gone",
        started_at: NOW - 900_000,
        repo_key: "a",
      });
  });
}

async function checkNaming(first: Pass) {
  const expected: Record<string, string[]> = {
    "A-1": [NO_REPO, NO_CRITERIA],
    "A-2": [NO_CRITERIA],
    "A-4": ["malformed criterion record, line 8: not a criterion record"],
    "A-5": ["malformed Decided section"],
  };
  for (const [id, gaps] of Object.entries(expected)) {
    const found = first.of(id);
    expect(found?.disposition).toBe("groom");
    for (const gap of gaps) {
      expect(found?.reason).toContain(gap);
      expect(first.entry(id)).toContain(gap);
    }
    expect(found?.reason.split("; ")).toHaveLength(gaps.length);
  }
  expect(first.of("A-1")?.reason).toBe(`${NO_REPO}; ${NO_CRITERIA}`);
  expect(first.of("A-2")?.reason).toBe(NO_CRITERIA);
  // A card whose Repo: key the project lacks is left out: recorded, never named.
  for (const id of ["A-3", "A-6"]) {
    expect(first.of(id)).toEqual({
      card: id,
      disposition: "groom",
      reason: "repo: no repository c in project p",
    });
    expect(first.message).not.toMatch(new RegExp(`\\b${id}\\b`));
  }
  expect(first.message).toContain("devd owner-need add");
  for (const id of ["A-7", "A-8", "A-9", "A-10", "A-11"]) {
    expect(first.of(id)).toEqual({ card: id, disposition: "waiting", reason: NAMED });
    expect(first.entry(id)).toBe("");
  }
}

/** Each card a pass named has a saved block. */
function expectBlocks(w: World, seen: Set<string>) {
  for (const [pass, record] of Object.entries(w.passes))
    for (const c of record.cards)
      if (
        (c.disposition === "groom" && !c.reason.startsWith("repo: no repository")) ||
        c.reason === NAMED
      )
        expect(seen).toContain(`${pass}:${c.card}`);
}

/** Criterion 8: every saved block holds its own card's text, and its gaps equal its pass's record. */
function checkSaved(w: World) {
  const blocks = readFileSync(join(w.home, "m3122-gaps.txt"), "utf8").split("== ").slice(1);
  const seen = new Set<string>();
  let withGaps = 0;
  for (const block of blocks) {
    const [, id = "", pass = ""] = /^(A-\d+) (pass \d+)\n/.exec(block) ?? [];
    expect(block).toContain(`Note for ${id}.`);
    seen.add(`${pass}:${id}`);
    const record = w.passes[pass];
    const gaps = derive(block, STORED[id] ?? [], PRIOR[id] ?? null);
    const reason = record?.cards.find((c) => c.card === id)?.reason ?? "";
    expect(record?.entry(id)).toBeDefined();
    if (gaps.length === 0) {
      expect(reason).toBe(NAMED);
      expect(record?.entry(id)).toBe("");
    } else {
      withGaps++;
      sameGaps(reason, gaps);
      sameGaps(record?.entry(id) ?? "", gaps);
      expect(reason.split("; ")).toHaveLength(gaps.length);
    }
  }
  expectBlocks(w, seen);
  expect(withGaps).toBeGreaterThanOrEqual(4);
}

async function checkParks(w: World) {
  // Criterion 5: parks.
  const refusals: [string, string[], string[]][] = [
    ["A-1", [], [NO_REPO, NO_CRITERIA]],
    ["A-3", [], ["no repository c"]],
    ["A-3", ["--until", new Date(NOW + 86_400_000).toISOString()], ["no repository c"]],
    ["A-2", [], [NO_CRITERIA]],
    ["A-4", [], ["malformed criterion record"]],
    ["A-5", [], ["malformed Decided section"]],
  ];
  for (const [id, extra, gaps] of refusals) {
    const r = await w.park("tl", id, ...extra);
    expect(r.code).not.toBe(0);
    for (const gap of gaps) expect(r.text).toContain(gap);
    expect(r.text).toContain("devd owner-need add");
    if (gaps.length === 1 && id !== "A-5") expect(r.text).not.toContain(NO_REPO);
  }
  expect(w.parkEvents()).toEqual([]);
  for (const id of ["A-11", "A-7", "A-8", "A-9", "A-10"])
    expect((await w.park("tl", id)).code).toBe(0);
  expect((await w.park("em", "A-4")).code).toBe(0);
  expect((await w.park(null, "A-5")).code).toBe(0);
  expect(w.parkEvents()).toEqual([
    "A-11:id-tl",
    "A-7:id-tl",
    "A-8:id-tl",
    "A-9:id-tl",
    "A-10:id-tl",
    "A-4:id-em",
    "A-5:operator",
  ]);
}

async function checkNeed(w: World) {
  const put = (id: string, text: string) =>
    w.tracker.put(id, "Backlog", id, `Note for ${id}.\n\n${text}`);
  // Criterion 6: an owner need holds the card while its text is fixed.
  await w.devd("tl", "gap", "resource", "add", "decision", "repo-choice");
  const added = await w.devd(
    "tl",
    "owner-need",
    "add",
    "A-1",
    "which repo holds the fix",
    "--kind",
    "decision",
    "--resource",
    "repo-choice",
  );
  expect([added.code, added.text]).toEqual([0, expect.any(String)]);
  const id = /need (\d+)/.exec(added.text)?.[1] ?? "";
  put("A-20", `${CRITERIA.replace("1.", "1. Other")}Repo: a\n`);
  const held = await w.tick("pass 2");
  expect(held.of("A-1")?.disposition).toBe("waiting");
  expect(held.of("A-1")?.reason).toBe(`waiting on owner need ${id}: which repo holds the fix`);
  expect(held.message).not.toMatch(/\bA-1\b/);
  expect((await w.devd(null, "owner-need", "list")).text).toContain("which repo holds the fix");

  put("A-1", `Repo: a\n\n${CRITERIA}`);
  put("A-21", `Repo: a\n\n${CRITERIA}`);
  const still = await w.tick("pass 3");
  expect(still.of("A-1")?.reason).toBe(`waiting on owner need ${id}: which repo holds the fix`);
  expect(still.message).not.toMatch(/\bA-1\b/);

  expect((await w.devd(null, "owner-need", "met", id)).code).toBe(0);
  const back = await w.tick("pass 4");
  // A-1 was named in an earlier pass: it waits 24 hours for the same text, and no message names it.
  expect(back.of("A-1")).toEqual({
    card: "A-1",
    disposition: "waiting",
    reason: "named to the lead within 24 hours",
  });
}

test("the pass names each gap, a TL cannot park them, and an owner need holds a card", async () => {
  const w = setup(20, ["a", "b"]);
  await seed(w);
  const first = await w.tick("pass 1");
  checkNaming(first);
  await checkParks(w);
  await checkNeed(w);
  checkSaved(w);
});

test("a project with one named repo gives no repo gap, and a TL parks its card", async () => {
  const w = setup(20, ["a"]);
  w.tracker.put("A-1", "Backlog", "one", `Do it.\n\n${CRITERIA}`);
  const pass = await w.tick("pass 1");
  expect(pass.of("A-1")).toEqual({ card: "A-1", disposition: "waiting", reason: NAMED });
  expect((await w.park("tl", "A-1")).code).toBe(0);
  expect(w.parkEvents()).toEqual(["A-1:id-tl"]);
});

test("an owner need holds a card past the naming limit", async () => {
  const w = setup(2, ["a", "b"]);
  for (const id of ["A-1", "A-2", "A-3"]) w.tracker.put(id, "Backlog", id, "Do it.");
  w.tracker.put("A-4", "Backlog", "four", `Repo: a\n\n${CRITERIA}`);
  await w.devd("tl", "gap", "resource", "add", "decision", "repo-choice");
  const added = await w.devd(
    "tl",
    "owner-need",
    "add",
    "A-4",
    "which repo holds the fix",
    "--kind",
    "decision",
    "--resource",
    "repo-choice",
  );
  const id = /need (\d+)/.exec(added.text)?.[1] ?? "";
  const pass = await w.tick("pass 1");
  expect(pass.of("A-1")?.disposition).toBe("groom");
  expect(pass.of("A-2")?.disposition).toBe("groom");
  expect(pass.of("A-3")).toBeUndefined();
  expect(pass.of("A-4")?.reason).toBe(`waiting on owner need ${id}: which repo holds the fix`);
  expect(pass.message).toMatch(/A-1 .*A-2 /);
  expect(pass.message).not.toMatch(/\bA-3\b|\bA-4\b/);
});
