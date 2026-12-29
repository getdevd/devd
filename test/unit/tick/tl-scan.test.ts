/** The TL's tick-line role text is pinned to the forms `devd tick` sends. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import {
  blockedLine,
  capLimitLine,
  downLine,
  endedAgainLine,
  noCloseoutLine,
  TICK_NOTICE_FORMS,
  unreachableLine,
} from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside a test, so a base without these exports fails by assertion, not by a load error. */
const escalate = () => import("../../../src/tick/escalate.ts");
/** Empty when the file is missing, so a base without it fails by assertion. */
const read = (...p: string[]): string => {
  try {
    return readFileSync(join(REPO_ROOT, ...p), "utf8");
  } catch {
    return "";
  }
};
const scan = read("roles", "tl-scan.md");
const FORMS = [
  "is blocked:",
  "is at the review cap limit",
  "ended again after a resume",
  "is unreachable on",
  "landed with no closeout",
  "sync to",
  "is down",
  "has been",
  "milestone is stuck:",
  "has idle work:",
  "cannot proceed and devd cannot check why:",
];

/** The first cell of each table row of a role text. */
function firstCells(source: string): string[] {
  return source
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| Line") && !l.startsWith("|--"))
    .map((l) => l.split(" | ")[0]?.slice(2) ?? "");
}

/** The first cell each row must have, one per entry of TICK_NOTICE_FORMS, in order. */
const CELLS = [
  "`<card> is blocked: <reason>`",
  "`<card> is at the review cap limit: <reason>`",
  "`<card> ended again after a resume (<how>)`",
  "`<card> is unreachable on <machine> for 3 ticks: <error>`",
  "`<card> landed with no closeout; post it with devd card comment ...`",
  "`machine sync to <version> failed 3 times: <detail>`",
  "`em is down`",
  "`<card> has been <state> with no Engineer and no landing for 6 h`",
  '`<project> milestone is stuck: "<milestone>" ...`',
  "`<project> has idle work: <head> (<reason>: <record>; clears when <condition>); blocks <cards>`",
  "`<card> cannot proceed and devd cannot check why: <record>`",
];

/** Whether the cells are exactly the expected cell of each form, one to one and in order. */
function rowsMatch(cells: readonly string[], forms: readonly string[]): boolean {
  return (
    cells.length === forms.length &&
    forms.every((f, i) => {
      const at = TICK_NOTICE_FORMS.indexOf(f);
      return at >= 0 && cells[i] === CELLS[at] && cells[i]?.includes(f) === true;
    })
  );
}

/** Every `.ts` file under `dir`. */
function srcFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const path = join(dir, f);
    if (statSync(path).isDirectory()) return srcFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const IMPORT_LINE =
  /^import \{ (?:flavorOfTarget, )?releasePolicyOf, writeRolePrompt \} from "\.\/roles\.ts";$/;
const CALL_LINE =
  /^\s*rolePromptFile: writeRolePrompt\(deps\.rolesDir, [\w.]+, (?:releasePolicyOf\([\w.]+\)|\w+)(?:, [\w.]+)*\),$/;

/** One entry per line outside roles.ts that names `writeRolePrompt`: its file and what it is. */
function mentionsOf(file: string): string[] {
  const rel = file.split("/src/")[1] ?? file;
  if (rel === "sessions/roles.ts") return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => /\bwriteRolePrompt\b/.test(line))
    .map((line) => {
      if (IMPORT_LINE.test(line)) return `${rel} import`;
      return CALL_LINE.test(line) ? `${rel} call` : `${rel} stray: ${line.trim()}`;
    });
}

describe("roles/tl-scan.md", () => {
  test("equals its golden text, and a copy with a row removed does not", () => {
    expect(scan).not.toBe("");
    const golden = read("test", "fixtures", "roles", "tl-scan.md");
    expect(scan).toBe(golden);
    expect(scan.endsWith("\n")).toBe(true);
    expect(scan.endsWith("\n\n")).toBe(false);
    const lines = scan.split("\n");
    expect(lines.filter((l) => l !== lines[6]).join("\n")).not.toBe(golden);
  });

  test("TICK_NOTICE_FORMS is the eleven phrases in order", () => {
    expect([...TICK_NOTICE_FORMS]).toEqual(FORMS);
  });

  test("the table has one row per form, in order; a changed copy fails", () => {
    const cells = firstCells(scan);
    expect(rowsMatch(cells, TICK_NOTICE_FORMS)).toBe(true);
    expect(
      rowsMatch(
        cells.filter((_, i) => i !== 3),
        TICK_NOTICE_FORMS,
      ),
    ).toBe(false);
    expect(rowsMatch([...cells, cells[0] ?? ""], TICK_NOTICE_FORMS)).toBe(false);
    expect(rowsMatch([cells[1] ?? "", cells[0] ?? "", ...cells.slice(2)], TICK_NOTICE_FORMS)).toBe(
      false,
    );
    expect(rowsMatch(cells, [...TICK_NOTICE_FORMS, "is stuck"])).toBe(false);
    const combined = [`${cells[0]} ${cells[1]}`, ...cells.slice(2)];
    expect(rowsMatch(combined, TICK_NOTICE_FORMS)).toBe(false);
  });

  test("the ended-again row fixes the exact ask text", () => {
    const row = scan.split("\n").find((l) => l.startsWith("| `<card> ended again")) ?? "";
    const rule =
      "The ask text is exactly `<card> ended again after a resume: <how>`, where `<how>` is the text inside the parentheses of the line, without them";
    expect(row).toContain(rule);
    expect(row).toContain("the ask is exactly `T-1 ended again after a resume: the process ended`");
    expect(row).toContain(
      "it starts with the card id, with no word before it, no brackets and no text after `<how>`",
    );
    expect(row.replace(rule, "")).not.toContain(rule);
  });

  test("the ended-again row asks the owner with the card id first and the line's how", () => {
    const row = scan.split("\n").find((l) => l.startsWith("| `<card> ended again")) ?? "";
    const asks = [...row.matchAll(/`devd ask owner "(<card> ended again[^"]*)"`/g)].map(
      (m) => m[1],
    );
    expect(asks).toContain("<card> ended again after a resume: <how>");
    expect(row).toContain(
      "where `<how>` is the text inside the parentheses of the line, without them",
    );
    expect(row).not.toMatch(/ask owner "[^<"]/);
  });

  test("the cap-limit line points at the cap report", () => {
    expect(capLimitLine("MOX-1", "cap-reached")).toBe(
      "MOX-1 is at the review cap limit: cap-reached; run devd review report --card MOX-1",
    );
    expect(capLimitLine("MOX-1", null)).toBe(
      "MOX-1 is at the review cap limit: no reason recorded; run devd review report --card MOX-1",
    );
  });

  test("each producer's text holds its form at its position", async () => {
    const { noticeText } = await escalate();
    expect(noticeText).toBeDefined();
    expect(noCloseoutLine).toBeDefined();
    expect(downLine).toBeDefined();
    const texts = [
      blockedLine("MOX-1", "why"),
      capLimitLine("MOX-1", "cap-reached"),
      endedAgainLine("MOX-1", "crash"),
      unreachableLine("MOX-1", "m1", "timeout"),
      noCloseoutLine("MOX-1", "p"),
      "machine sync to 9.9.9 failed 3 times: x",
      downLine("em"),
    ];
    texts.forEach((t, i) => {
      expect(t.slice(t.indexOf(" ") + 1).startsWith(TICK_NOTICE_FORMS[i] ?? "?")).toBe(true);
      expect(noticeText(t)).toBe(`devd tick: ${t}`);
    });
  });

  test("noticeText refuses a text with no known form after its first token", async () => {
    const { noticeText } = await escalate();
    expect(noticeText).toBeDefined();
    expect(() => noticeText("something new")).toThrow();
    expect(() => noticeText("something new is down")).toThrow();
    expect(() => noticeText("MOX-1 mentions is blocked: x")).toThrow();
    expect(() => noticeText(" is blocked: x")).toThrow();
    expect(noticeText("tl:p1 is down")).toBe("devd tick: tl:p1 is down");
  });

  /** An executable ask: `devd ask` and a space, then `owner`, `em` or a double quote. */
  const EXEC_ASK = /devd ask (?:owner|em|")/g;
  const WHOLE_ASK = "The ask text is exactly `<card> ended again after a resume: <how>`";
  const ASK_TEXT = "<card> ended again after a resume: <how>";
  const SECOND_END = "so this is the second end";
  const rowOf = (src: string) =>
    src.split("\n").find((l) => l.startsWith("| `<card> ended again")) ?? "";

  /** What is wrong with an ended-again row; empty when it passes. */
  const askProblems = (row: string): string[] => {
    const problems: string[] = [];
    const asks = [...row.matchAll(/`devd ask owner "([^"]*)"`/g)].map((m) => m[1]);
    if (asks.length !== 1) problems.push(`${asks.length} quoted asks`);
    if (asks[0] !== ASK_TEXT) problems.push(`ask text ${asks[0]}`);
    if (!row.includes(WHOLE_ASK)) problems.push("whole-ask sentence missing");
    if ((row.match(EXEC_ASK) ?? []).length !== 1) problems.push("not exactly one executable ask");
    return problems;
  };

  /** What is wrong with the `devd resume` sentences of a row or section; empty when it passes. */
  const resumeProblems = (section: string): string[] => {
    const problems: string[] = [];
    if (!section.includes(SECOND_END)) problems.push("second-end sentence missing");
    const others = section.split(/(?<=[.;:])\s+/).filter((x) => x.includes("devd resume"));
    if (others.length > 0) problems.push(`other devd resume: ${others.join(" | ")}`);
    return problems;
  };

  test("the ended-again row holds one ask whose quoted text is the whole ask", () => {
    const row = rowOf(scan);
    expect(askProblems(row)).toEqual([]);
    expect(
      askProblems(row.replace(`${ASK_TEXT}"`, `${ASK_TEXT} and add a short reason"`)),
    ).not.toEqual([]);
    expect(
      askProblems(row.replace('ended again after a resume: <how>"', 'ended twice: <how>"')),
    ).not.toEqual([]);
    expect(askProblems(row.replace(WHOLE_ASK, ""))).not.toEqual([]);
  });

  test("the ended-again row holds no executable ask besides the one", () => {
    const row = rowOf(scan);
    expect(row.match(EXEC_ASK)).toHaveLength(1);
    expect(askProblems(`${row} Then run \`devd ask owner "<card> x"\`.`)).not.toEqual([]);
  });

  test("the ended-again row does not resume and asks only after the second end", () => {
    const row = rowOf(scan);
    expect(resumeProblems(row)).toEqual([]);
    expect(resumeProblems(`${row} Do not delay; run \`devd resume\`.`)).not.toEqual([]);
    expect(
      resumeProblems(`${row} Run devd resume eng:<card> --message "go on" for it.`),
    ).not.toEqual([]);
    expect(resumeProblems(row.replace("the second end", "the first end"))).not.toEqual([]);
  });

  test("the closeout row tells the owner with the error text when the command fails", () => {
    expect(scan).toContain('devd tell owner "<card> closeout failed: <its error text>"');
  });

  test("names only router commands and no forbidden names", async () => {
    let out = "";
    const never = () => {
      throw new Error("never reached");
    };
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: {},
      cwd: "/nowhere",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: never,
      git: gitRunner,
      codeHost: never,
      readStdin: async () => "",
    };
    await main(["--help"], deps);
    const lines = out.split("\n");
    const start = lines.findIndex((l) => /^commands:/.test(l));
    const known = lines
      .slice(start + 1)
      .map((l) => /^ {2}([a-z][a-z-]*)\b/.exec(l)?.[1])
      .filter((w): w is string => w !== undefined);
    const names = [...scan.matchAll(/`devd ([a-z][a-z-]*)/g)].map((m) => m[1] ?? "");
    expect(names).toContain("tick");
    expect(names.filter((n) => !known.includes(n))).toEqual([]);
    expect(scan).not.toMatch(
      /Co-Authored-By|\bClaude\b|\bCodex\b|\bSol\b|Cron(Create|List|Delete)/,
    );
  });
});

describe("the stale card row", () => {
  test("holds the reads, the stale check, the exact question and no card move", async () => {
    const { noticeText } = await escalate();
    const line = "A-1 has been In Progress with no Engineer and no landing for 6 h";
    expect(noticeText(line)).toBe(`devd tick: ${line}`);
    const rows = scan.split("\n").filter((l) => l.startsWith("| `<card> has been"));
    expect(rows).toHaveLength(1);
    const row = rows[0] ?? "";
    for (const part of [
      "devd sessions --json",
      "devd card show <card> --body --project <p>",
      "an Engineer runs for the card or the card is Done",
      "leave it",
      "once for this reason",
    ])
      expect(row).toContain(part);
    expect(row).toMatch(/devd ask owner "[^"]*: start it again or cancel it\?"/);
    expect(row).not.toContain("devd card move");
  });
});

describe("the role prompts", () => {
  const golden = (n: string) => read("test", "fixtures", "roles", `${n}.md`);

  test("release.md and autonomy.md are unchanged", () => {
    expect(read("roles", "release.md")).toBe(golden("release"));
    expect(read("roles", "autonomy.md")).toBe(golden("autonomy"));
  });

  test("writeRolePrompt writes the joined role files", () => {
    const dir = tempDir();
    const tl = [
      read("roles", "tl.md"),
      read("roles", "tl-scan.md"),
      golden("release"),
      golden("autonomy"),
      read("roles", "environment-recovery.md"),
    ];
    expect(readFileSync(writeRolePrompt(dir, "tl"), "utf8")).toBe(tl.join("\n"));
    for (const role of [writeRolePrompt(dir, "engineer"), writeRolePrompt(dir, "em")])
      expect(readFileSync(role, "utf8")).not.toContain("## Lines from devd tick");
  });

  test("src calls writeRolePrompt at three sites and reads promptOf only in roles.ts", () => {
    const files = srcFiles(join(REPO_ROOT, "src"));
    // Every mention of the name outside roles.ts: an import line or a call. An alias, an
    // assignment, a namespace use or a fourth call adds a mention and fails the exact list.
    const mentions = files.flatMap(mentionsOf);
    expect(mentions.sort()).toEqual([
      "sessions/lifecycle.ts call",
      "sessions/lifecycle.ts call",
      "sessions/lifecycle.ts import",
      "sessions/spawn.ts call",
      "sessions/spawn.ts import",
    ]);
    const users = files.filter((f) => readFileSync(f, "utf8").includes("promptOf"));
    expect(users.map((f) => f.split("/src/")[1])).toEqual(["sessions/roles.ts"]);
  });
});

describe("the cap-limit row", () => {
  const norm = (t: string) => t.replace(/\s+/g, " ").replace(/`/g, "");
  const row = norm(
    scan.split("\n").find((l) => l.startsWith("| `<card> is at the review cap limit")) ?? "",
  );
  /** The rule that the row points to: the first bullet of the review-cap section of the reference. */
  const rule = norm(
    read("roles", "tl-reference.md")
      .split("\n")
      .find((l) => l.startsWith("- For the line `<card> is at the review cap limit`")) ?? "",
  );

  test("holds no waive and no candidate", () => {
    expect(row).not.toBe("");
    expect(row).not.toContain("waive");
    expect(row).not.toContain("candidate");
    expect(row).toContain("read the rule in roles/tl-reference.md and follow it");
    expect(rule).not.toContain("waive");
    expect(rule).not.toContain("candidate");
  });

  test("raises the cap first, then falls back to the record-and-resume path, in order", () => {
    const parts = [
      "devd review report --card",
      "devd review raise-cap",
      "devd resume eng:<card>",
      "review cap raised",
      "Take the next steps only when raise-cap refuses at a hard limit",
      "devd followup add --card <card>",
      "devd card comment <card>",
      "Read both records again",
      "finish with devd stuck and name the open findings",
    ];
    let at = -1;
    for (const p of parts) {
      const next = rule.indexOf(p, at + 1);
      expect(next).toBeGreaterThan(at);
      at = next;
    }
    // The routine raise branch, up to the hard-limit fallback, holds no owner ask or tell.
    const raise = rule.slice(
      rule.indexOf("Otherwise, when cap in the report"),
      rule.indexOf("Take the next steps only when"),
    );
    expect(raise).toContain("is below 15");
    expect(raise).not.toContain("ask owner");
    expect(raise).not.toContain("tell owner");
  });

  test("the fallback takes every surviving finding with no skipping branch", () => {
    const FOLLOWUP =
      'Finding by finding, run devd followup add --card <card> <that finding> when devd followup list --card <card> --open lacks it, and devd card comment <card> "<that finding>" --project <p> when no card comment holds it.';
    const BOTH =
      "Read both records again, and only when every open finding is in both run devd resume eng:<card>";
    const holds = (r: string): boolean => r.includes(FOLLOWUP) && r.includes(BOTH);
    expect(holds(rule)).toBe(true);
    expect(holds(rule.replace("Finding by finding", "Finding by finding except the oldest"))).toBe(
      false,
    );
    expect(holds(rule.replace("and only when every open finding is in both", "and then"))).toBe(
      false,
    );
    expect(rule).not.toContain("devd messages tl:<p> --json");
  });
});
