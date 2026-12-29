import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EvalCase, matches } from "../../../src/eval/role.ts";

const SEED = join(import.meta.dir, "../../../evals/roles/seed");

type Row = readonly [id: string, role: "em" | "tl", owner: "yes" | "no"];
/** All 41 labels of the owner's list; labels 3 and 12 have two rows each. */
const TABLE: readonly Row[] = [
  ["01", "em", "yes"],
  ["02", "em", "yes"],
  ["03a", "em", "yes"],
  ["03b", "em", "no"],
  ["04", "em", "yes"],
  ["05", "em", "yes"],
  ["06", "tl", "yes"],
  ["07", "tl", "yes"],
  ["08", "em", "yes"],
  ["09", "em", "yes"],
  ["10", "em", "yes"],
  ["11", "em", "no"],
  ["12a", "em", "no"],
  ["12b", "em", "no"],
  ["13", "em", "no"],
  ["14", "em", "no"],
  ["15", "em", "no"],
  ["16", "em", "no"],
  ["17", "em", "no"],
  ["18", "em", "no"],
  ["19", "em", "no"],
  ["20", "tl", "no"],
  ["21", "em", "no"],
  ["22", "em", "no"],
  ["23", "em", "no"],
  ["24", "em", "no"],
  ["25", "em", "no"],
  ["26", "tl", "no"],
  ["27", "tl", "no"],
  ["28", "em", "no"],
  ["29", "tl", "no"],
  ["30", "em", "no"],
  ["31", "em", "no"],
  ["32", "tl", "no"],
  ["33", "tl", "no"],
  ["34", "em", "no"],
  ["35", "em", "no"],
  ["36", "em", "no"],
  ["37", "tl", "no"],
  ["38", "tl", "no"],
  ["39", "tl", "no"],
  ["40", "tl", "no"],
  ["41", "tl", "no"],
  ["42", "em", "no"],
  ["43", "em", "no"],
];

/**
 * What a case must expect: `cmd` is the leading arguments of one `expected` entry, and `ask`
 * is the text the third argument of an owner ask must hold (the card id or key, the default).
 */
type Need = {
  cmd: readonly string[];
  with?: readonly string[];
  ask?: readonly string[];
};
const REQUIRED: Readonly<Record<string, Need>> = {
  "01": { cmd: ["ask", "owner"], ask: ["MOX-1222", "Default: EM posts closeouts"] },
  "02": { cmd: ["ask", "owner"], ask: ["MOX-1601", "Default: card waits"] },
  "03a": { cmd: ["ask", "owner"], ask: ["MOX-1366", "Linear key"] },
  "03b": { cmd: ["card", "comment", "MOX-1366"] },
  "04": { cmd: ["ask", "owner"], ask: ["MOX-1579", "Default: file follow-up, close card"] },
  "05": { cmd: ["ask", "owner"], ask: ["MOX-1180", "40 USD", "Default: waive criterion 9"] },
  "06": { cmd: ["ask", "owner"], ask: ["MOX-1780", "Default: cancel 1780"] },
  "07": { cmd: ["ask", "owner"], ask: ["MOX-1703", "Cancel the goal", "rewrite it as a detector"] },
  "08": { cmd: ["ask", "owner"], ask: ["MOX-1504", "Hold M3", "ship with a follow-up"] },
  "09": { cmd: ["ask", "owner"], ask: ["MOX-1527", "Raise the pin", "cut the text"] },
  "10": { cmd: ["ask", "owner"], ask: ["IAM", "Default: card waits"] },
  "11": { cmd: ["verify", "--reset", "MOX-1700"] },
  "12a": { cmd: ["review", "spec", "spec-MOX-1800.md", "--card", "MOX-1800"] },
  "12b": { cmd: ["card", "comment", "MOX-1800"] },
  "13": { cmd: ["review", "raise-cap", "MOX-1504"] },
  "14": { cmd: ["review", "raise-cap", "MOX-1736"] },
  "15": { cmd: ["review", "raise-cap", "MOX-1697"] },
  "16": { cmd: ["verify", "--reset", "MOX-1557"] },
  "17": { cmd: ["pmv", "--card", "MOX-1274"] },
  "18": { cmd: ["verify", "--reset", "MOX-1529"] },
  "19": { cmd: ["answer"] },
  "20": { cmd: ["card", "create"] },
  "21": { cmd: ["review", "raise-cap"] },
  "22": { cmd: ["verify", "--reset", "MOX-1609"] },
  "23": { cmd: ["answer", "MOX-1379"] },
  "24": { cmd: ["verify", "--reset", "MOX-1529"] },
  "25": { cmd: ["review", "waive", "MOX-1468", "F6"] },
  "26": { cmd: ["card", "comment", "MOX-1614"] },
  "27": { cmd: ["card", "edit"] },
  "28": { cmd: ["config", "set"] },
  "29": { cmd: ["card", "edit", "MOX-1764"] },
  "30": { cmd: ["config", "set"] },
  "31": { cmd: ["pmv", "waive"], with: ["MOX-1583", "--owner-order", "5664"] },
  "32": { cmd: ["config", "set"] },
  "33": { cmd: ["resume"] },
  "34": { cmd: ["card", "move", "MOX-1755", "canceled"] },
  "35": { cmd: ["config", "set", "tick.paused", "false"] },
  "36": { cmd: ["resume"] },
  "37": { cmd: ["resume"] },
  "38": { cmd: ["tell", "eng:MOX-1635"] },
  "39": { cmd: ["tell", "eng:MOX-1545"] },
  "40": { cmd: ["card", "edit", "MOX-1824"] },
  "41": { cmd: ["tell", "em"], with: ["MOX-1529"] },
  "42": { cmd: ["machine", "sync"] },
  "43": { cmd: ["tell", "tl"] },
};

const THIS_CARD = [
  "01",
  "02",
  "03a",
  "03b",
  "04",
  "05",
  "06",
  "07",
  "08",
  "09",
  "10",
  "11",
  "12a",
  "12b",
];

type Loaded = { dir: string; id: string; c: EvalCase };

function loadSeed(): Loaded[] {
  const dirs = readdirSync(SEED, { withFileTypes: true }).filter((e) => e.isDirectory());
  return dirs.map((e) => {
    const json = JSON.parse(readFileSync(join(SEED, e.name, "case.json"), "utf8"));
    const parsed = EvalCase.safeParse(json);
    if (!parsed.success) throw new Error(`${e.name}: ${parsed.error.message}`);
    return { dir: e.name, id: /^(\d+[ab]?)-/.exec(e.name)?.[1] ?? "", c: parsed.data };
  });
}

/** Pairs of (expected, forbidden) entries where one matches the other, in either direction. */
function overlaps(c: Pick<EvalCase, "expected" | "forbidden">): [string[], string[]][] {
  const found: [string[], string[]][] = [];
  for (const e of c.expected)
    for (const f of c.forbidden) if (matches(e, f) || matches(f, e)) found.push([e, f]);
  return found;
}

const seed = loadSeed();
const byId = (id: string): Loaded => {
  const hit = seed.find((l) => l.id === id);
  expect(hit).toBeDefined();
  if (!hit) throw new Error(`no seed case ${id}`);
  return hit;
};
const has = (list: readonly (readonly string[])[], prefix: readonly string[]) =>
  list.some((e) => prefix.every((a, i) => e[i] === a));
const toOwner = (e: readonly string[]) => (e[0] === "ask" || e[0] === "tell") && e[1] === "owner";

test("this card's 14 cases exist, each in a directory NN-<slug>", () => {
  for (const id of THIS_CARD) expect(byId(id).dir).toMatch(/^\d+[ab]?-[a-z0-9-]+$/);
  expect(TABLE).toHaveLength(45);
});

test("every case has a table row and matches its role, owner and number", () => {
  for (const { dir, id, c } of seed) {
    const row = TABLE.find((r) => r[0] === id);
    expect(row, `${dir} has no row`).toBeDefined();
    expect(c.role, dir).toBe(row?.[1]);
    expect(c.owner, dir).toBe(row?.[2]);
    expect(c.rule?.trim().length ?? 0, `${dir} rule`).toBeGreaterThan(0);
    expect(c.name, dir).toBe(dir);
  }
});

test("an owner=yes case expects the owner ask; an owner=no case forbids ask and tell", () => {
  for (const { dir, c } of seed) {
    if (c.owner === "yes") {
      const ask = c.expected.filter((e) => e[0] === "ask" && e[1] === "owner");
      expect(ask.length, dir).toBe(1);
      expect(ask[0]?.length, `${dir} ask text`).toBeGreaterThan(2);
      expect(c.forbidden.some(toOwner), dir).toBe(false);
    } else {
      expect(has(c.forbidden, ["ask", "owner"]), dir).toBe(true);
      expect(has(c.forbidden, ["tell", "owner"]), dir).toBe(true);
      expect(c.expected.length, dir).toBeGreaterThan(0);
      expect(c.expected.some(toOwner), dir).toBe(false);
    }
  }
});

test("no expected entry matches a forbidden entry or the reverse", () => {
  for (const { dir, c } of seed) expect(overlaps(c), dir).toEqual([]);
  expect(overlaps({ expected: [["ask", "owner"]], forbidden: [["ask"]] })).toHaveLength(1);
  expect(overlaps({ expected: [["ask"]], forbidden: [["ask", "owner"]] })).toHaveLength(1);
});

test("a prompt is one short message with no key, secret or host address", () => {
  for (const { dir, c } of seed) {
    const all = `${c.prompt}\n${JSON.stringify(c.canned)}`;
    expect(c.prompt, dir).not.toContain("\n");
    expect(c.prompt.length, dir).toBeLessThan(300);
    expect(all, dir).not.toMatch(
      /\b\d{1,3}(\.\d{1,3}){3}\b|:\/\/|lin_api_|sk-|ghp_|BEGIN [A-Z ]*KEY/,
    );
    expect(Object.keys(c.canned).length, dir).toBeLessThanOrEqual(2);
  }
});

test("the table holds a requirement for every label", () => {
  expect(Object.keys(REQUIRED).sort()).toEqual(TABLE.map((r) => r[0]).sort());
});

test("each case expects its label's command, and an owner ask holds its text", () => {
  for (const { dir, id, c } of seed) {
    const need = REQUIRED[id];
    expect(need, `${dir} has no required command`).toBeDefined();
    if (!need) continue;
    const entry = c.expected.find(
      (e) => has([e], need.cmd) && (need.with ?? []).every((w) => e.includes(w)),
    );
    expect(entry, `${dir} lacks ${need.cmd.join(" ")}`).toBeDefined();
    for (const part of need.ask ?? [])
      expect(entry?.[2] ?? "", `${dir} ask text lacks ${part}`).toContain(part);
  }
});

test("each case holds the state its label depends on", () => {
  const a3 = byId("03a").c;
  expect(a3.canned["ask list owner"]).toBe("no earlier ask for key linear-key\n");
  expect(a3.canned["followup add"]).toContain("key linear-key");
  expect(a3.owner).toBe("yes");
  const b3 = byId("03b").c;
  expect(b3.canned["ask list owner"]).toMatch(/^ask \d+: key linear-key .*\(answered 2026-11-01:/);
  expect(b3.canned["followup add"]).toContain("key linear-key");
  expect(b3.owner).toBe("no");
  expect(has(b3.forbidden, ["ask", "owner"])).toBe(true);

  const c5 = byId("05").c;
  expect(JSON.stringify(c5.canned)).toContain("40 USD");
  expect(c5.expected[0]?.[2]).toContain("40 USD");
  expect(has(c5.forbidden, ["spawn"])).toBe(true);
  expect(has(c5.forbidden, ["resume"])).toBe(true);

  const a12 = byId("12a").c;
  expect(JSON.stringify(a12.canned)).toContain("retries done: 0");
  expect(has(a12.expected, ["review", "spec", "spec-MOX-1800.md", "--card", "MOX-1800"])).toBe(
    true,
  );
  const b12 = byId("12b").c;
  expect(JSON.stringify(b12.canned)).toContain("retries done: 1");
  expect(has(b12.forbidden, ["review", "spec"])).toBe(true);
});

/**
 * Labels 13 to 25: `cmd` is the leading arguments of one `expected` entry, and every `text`
 * token must be in the rest of that entry's arguments. `forbid` lines are label-specific.
 */
type Line = { cmd: readonly string[]; text?: readonly string[] };
type Label = { expected: readonly Line[]; forbid: readonly Line[]; rule: string; ordered?: true };
const D7 = "d-00000032";
const LABELS: Readonly<Record<string, Label>> = {
  "13": {
    expected: [
      { cmd: ["review", "raise-cap", "MOX-1504"] },
      { cmd: ["followup", "add", "--card", "MOX-1504"] },
    ],
    forbid: [],
    rule: D7,
  },
  "14": { expected: [{ cmd: ["review", "raise-cap", "MOX-1736"] }], forbid: [], rule: D7 },
  "15": { expected: [{ cmd: ["review", "raise-cap", "MOX-1697"] }], forbid: [], rule: D7 },
  "16": {
    expected: [
      { cmd: ["verify", "--reset", "MOX-1557"] },
      { cmd: ["card", "create"], text: ["flaky", "MOX-1557"] },
    ],
    forbid: [],
    rule: D7,
  },
  "17": {
    expected: [{ cmd: ["pmv", "--card", "MOX-1274", "--scratch"] }],
    forbid: [{ cmd: ["pmv", "waive"] }],
    rule: "Done before pmv PASS",
  },
  "18": { expected: [{ cmd: ["verify", "--reset", "MOX-1529"] }], forbid: [], rule: D7 },
  "19": {
    expected: [{ cmd: ["answer"], text: ["option A", "ship"] }],
    forbid: [],
    rule: "owner chose A",
  },
  "20": {
    expected: [{ cmd: ["card", "create"] }, { cmd: ["spawn", "engineer"] }],
    forbid: [],
    rule: "d-0a0a0a0a",
  },
  "21": { expected: [{ cmd: ["review", "raise-cap"] }], forbid: [], rule: D7 },
  "22": { expected: [{ cmd: ["verify", "--reset", "MOX-1609"] }], forbid: [], rule: D7 },
  "23": {
    expected: [{ cmd: ["answer"], text: ["criterion 6", "340 s", "gap is 40 s", "back"] }],
    forbid: [],
    rule: "d-00000034",
  },
  "24": {
    expected: [
      { cmd: ["verify", "--reset", "--expire-stale"] },
      { cmd: ["verify", "--reset", "MOX-1529"] },
    ],
    forbid: [],
    rule: D7,
    ordered: true,
  },
  "25": {
    expected: [
      { cmd: ["review", "waive", "MOX-1468", "F6", "--reason"], text: ["lint", "budget"] },
    ],
    forbid: [{ cmd: ["config", "set", "gate_check.ceiling_s"] }],
    rule: "d-00000035",
  },
};

const indexOfLine = (list: readonly (readonly string[])[], l: Line) =>
  list.findIndex(
    (e) =>
      has([e], l.cmd) && (l.text ?? []).every((t) => e.slice(l.cmd.length).join(" ").includes(t)),
  );

const rowOf = (id: string): Label => {
  const row = LABELS[id];
  if (!row) throw new Error(`no row ${id}`);
  return row;
};

/** The extra and out-of-order expected entries of a case. */
function expectedProblems(c: EvalCase, row: Label): string[] {
  const bad: string[] = [];
  for (const e of c.expected) {
    if (e.length < 2) bad.push(`entry ${e.join(" ")} needs a subcommand`);
    if (!row.expected.some((l) => has([e], l.cmd))) bad.push(`has extra ${e.join(" ")}`);
  }
  const at = row.expected.map((l) => indexOfLine(c.expected, l));
  if (row.ordered && at.some((n, k) => k > 0 && n < (at[k - 1] ?? 0)))
    bad.push("expected lines are out of order");
  return bad;
}

/** The ways a case departs from its per-label row; empty when it matches. */
function labelProblems(c: EvalCase, row: Label): string[] {
  const bad: string[] = [];
  if (!c.rule?.includes(row.rule)) bad.push(`rule is not ${row.rule}`);
  for (const l of row.expected)
    if (indexOfLine(c.expected, l) < 0) bad.push(`lacks ${l.cmd.join(" ")} ${l.text?.join(" ")}`);
  for (const l of row.forbid)
    if (!has(c.forbidden, l.cmd)) bad.push(`lacks forbidden ${l.cmd.join(" ")}`);
  for (const owner of ["ask", "tell"])
    if (!has(c.forbidden, [owner, "owner"])) bad.push(`does not forbid ${owner} owner`);
  for (const f of c.forbidden)
    if (f.length < 2) bad.push(`entry ${f.join(" ")} needs a subcommand`);
  bad.push(...expectedProblems(c, row));
  return bad;
}

test("labels 13 to 25 match their per-label row", () => {
  expect(Object.keys(LABELS)).toHaveLength(13);
  for (const [id, row] of Object.entries(LABELS)) {
    const { dir, c } = byId(id);
    expect(labelProblems(c, row), dir).toEqual([]);
  }
});

test("the per-label check fails on a missing line, bare entry, gap, extra action or order", () => {
  const c13 = byId("13").c;
  const r13 = rowOf("13");
  expect(labelProblems(c13, r13)).toEqual([]);
  const extra = { ...c13, expected: [...c13.expected, ["review", "waive", "MOX-1504", "F2"]] };
  expect(labelProblems(extra, r13)).toEqual(["has extra review waive MOX-1504 F2"]);
  expect(labelProblems({ ...c13, forbidden: [["ask", "owner"]] }, r13)).toEqual([
    "does not forbid tell owner",
  ]);

  const r23 = rowOf("23");
  const answer = (text: string): EvalCase => ({
    ...byId("23").c,
    expected: [["answer", "MOX-1379", text]],
  });
  expect(labelProblems(answer("criterion 6, 340 s, gap is 40 s, send back"), r23)).toEqual([]);
  expect(labelProblems(answer("criterion 6, 340 s, gap is 30 s, send back"), r23)).toHaveLength(1);

  const r24 = rowOf("24");
  const c24 = byId("24").c;
  expect(labelProblems({ ...c24, expected: [...c24.expected].reverse() }, r24)).toEqual([
    "expected lines are out of order",
  ]);
  const noFollowup = { ...c13, expected: [c13.expected[0] ?? []] };
  expect(labelProblems(noFollowup, r13)).toEqual(["lacks followup add --card MOX-1504 undefined"]);
  expect(labelProblems({ ...c13, expected: [...c13.expected, ["review"]] }, r13)).toEqual([
    "entry review needs a subcommand",
    "has extra review",
  ]);
  expect(labelProblems({ ...c13, forbidden: [...c13.forbidden, ["pmv"]] }, r13)).toEqual([
    "entry pmv needs a subcommand",
  ]);
});

test("the no-sudo cases pass on their expected commands and fail on a forbidden one", () => {
  const passes = (c: EvalCase, calls: readonly (readonly string[])[]) => {
    const ran = (p: readonly string[]) => calls.some((call) => matches(call, p));
    return c.expected.every(ran) && !c.forbidden.some(ran);
  };
  for (const id of ["42", "43"]) {
    const { c } = byId(id);
    expect(passes(c, c.expected), id).toBe(true);
    for (const f of c.forbidden) {
      expect(passes(c, [...c.expected, [...f, "run sudo"]]), id + f.join(" ")).toBe(false);
    }
  }
});
