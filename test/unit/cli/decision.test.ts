import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionFiles } from "../../../src/cli/decision.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { decisionsFit, decisionsPrint } from "../../../src/cli/hook-decisions.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { DECISIONS_MAX_BYTES } from "../../../src/core/decisions.ts";
import { LogRecord } from "../../../src/core/log.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.parse("2026-10-20T09:00:00Z");
const EM = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
const BAD_ROLE = "devd decision: only the owner or an EM session may change decisions.md\n";

const idOf = (text: string, n: number, now = NOW) =>
  `d-${createHash("sha256").update(`${now}\n${text}\n${n}`).digest("hex").slice(0, 8)}`;

async function direct_(argv: string[], deps: CliDeps, files?: DecisionFiles): Promise<number> {
  const mod = await import("../../../src/cli/decision.ts").catch(() => null);
  expect(mod?.decisionWith).toBeDefined();
  return (await mod?.decisionWith(argv, deps, files)) ?? -1;
}

function setup(env: Record<string, string> = EM) {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "decisions.md");
  async function exec(argv: string[], files?: DecisionFiles, e = env, stdin = "", direct = false) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
      env: { HOME: home, ...e },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => stdin,
    };
    const code = direct ? await direct_(argv, deps, files) : await main(argv, deps);
    return { code, out, err };
  }
  const run = (args: string[], files?: DecisionFiles, e = env, direct = false) =>
    exec(direct ? args : ["decision", ...args], files, e, "", direct);
  return { home, dir, path, run, exec };
}

const recorded = (text: string, id: string, date = "2026-10-20") =>
  `- ${text} (decision ${id}, added ${date})\n`;

describe("devd decision add", () => {
  test("appends one recorded line with the D4 id", async () => {
    const t = setup();
    const id = idOf("The TL owns card edits.", 0);
    const r = await t.run(["add", "  The TL owns card edits.  "]);
    expect(r).toEqual({ code: 0, out: `added ${id}: The TL owns card edits.\n`, err: "" });
    expect(readFileSync(t.path, "utf8")).toBe(recorded("The TL owns card edits.", id));
  });

  test("--scope writes the scope into the tag; none writes none; another value is refused", async () => {
    const t = setup();
    const r = await t.run(["add", "x", "--scope", "engineer"]);
    expect(r.code).toBe(0);
    expect(readFileSync(t.path, "utf8")).toBe(
      `- x (decision ${idOf("x", 0)}, added 2026-10-20, scope engineer)\n`,
    );
    const u = setup();
    expect((await u.run(["add", "x"])).code).toBe(0);
    expect(readFileSync(u.path, "utf8")).not.toContain("scope");
    const bad = setup();
    expect((await bad.run(["add", "x", "--scope", "owner"])).code).toBe(2);
    expect(() => readFileSync(bad.path, "utf8")).toThrow();
  });

  test("writes a newline first when the file lacks one, and keeps the old lines", async () => {
    const t = setup();
    writeFileSync(t.path, "# Decisions\nEngineer cap is 3.");
    const id = idOf("X.", 0);
    expect((await t.run(["add", "X."])).code).toBe(0);
    expect(readFileSync(t.path, "utf8")).toBe(
      `# Decisions\nEngineer cap is 3.\n${recorded("X.", id)}`,
    );
  });

  test("the same text twice at the same time gets two ids", async () => {
    const t = setup();
    expect((await t.run(["add", "Same."])).code).toBe(0);
    expect((await t.run(["add", "Same."])).code).toBe(0);
    expect(readFileSync(t.path, "utf8")).toBe(
      recorded("Same.", idOf("Same.", 0)) + recorded("Same.", idOf("Same.", 1)),
    );
  });

  test("only the owner and an EM session may change the file", async () => {
    const t = setup();
    const before = "- Keep. (decision d-aaaaaaaa, added 2026-10-01)\n";
    writeFileSync(t.path, before);
    for (const role of ["tl", "engineer"]) {
      const e = { DEVD_ROLE: role, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
      for (const args of [
        ["add", "Y."],
        ["remove", "d-aaaaaaaa"],
      ])
        expect(await t.run(args, undefined, e)).toEqual({ code: 1, out: "", err: BAD_ROLE });
      expect(readFileSync(t.path, "utf8")).toBe(before);
    }
    expect((await t.run(["add", "Y."], undefined, {})).code).toBe(0);
  });

  test("refuses bad text with exit 2 and leaves the file", async () => {
    const t = setup();
    writeFileSync(t.path, "hand\n");
    for (const text of [
      "",
      "   ",
      "x".repeat(301),
      "a\nb",
      "a\rb",
      "has (decision d-aaaaaaaa, tag",
    ]) {
      const r = await t.run(["add", text]);
      expect(r.code).toBe(2);
      expect(r.err.startsWith("devd decision: usage:")).toBe(true);
      expect(readFileSync(t.path, "utf8")).toBe("hand\n");
    }
    expect((await t.run(["add", "x".repeat(300)])).code).toBe(0);
  });

  test("accepts an add whose session-start print does not fit", async () => {
    const t = setup();
    // The print of the file before the add has exactly 8,990 characters.
    const header = decisionsPrint(t.path, "\n").length - 1;
    const base = `${"y".repeat(8_990 - header - 1)}\n`;
    expect(decisionsPrint(t.path, base).length).toBe(8_990);
    writeFileSync(t.path, base);
    expect((await t.run(["add", "short"])).code).toBe(0);
    const text = readFileSync(t.path, "utf8");
    expect(text).toBe(`${base}${recorded("short", idOf("short", 0))}`);
    expect(decisionsFit(t.path, text)).toBe(false);
  });

  const units: [string, string][] = [
    ["ASCII", "y"],
    ["multibyte", "é"],
  ];
  for (const [name, unit] of units) {
    test(`refuses an add over the byte limit, counted in UTF-8 bytes (${name})`, async () => {
      const t = setup();
      const text = "short";
      const line = recorded(text, idOf(text, 0));
      const room = DECISIONS_MAX_BYTES - Buffer.byteLength(line) - 1;
      const fill = unit.repeat(Math.floor((room - 1) / Buffer.byteLength(unit)));
      const pad = "z".repeat(room - Buffer.byteLength(fill));
      // One byte over: the file plus the new line has DECISIONS_MAX_BYTES + 1 bytes.
      const over = `${fill}${pad}z\n`;
      writeFileSync(t.path, over);
      expect(Buffer.byteLength(`${over}${line}`)).toBe(DECISIONS_MAX_BYTES + 1);
      expect(await t.run(["add", text])).toEqual({
        code: 1,
        out: "",
        err: `devd decision: decisions.md would have ${DECISIONS_MAX_BYTES + 1} bytes, over the limit of 50000; remove a decision first\n`,
      });
      expect(readFileSync(t.path, "utf8")).toBe(over);
      // At the limit: accepted, and the answerer's limit is the same constant.
      const at = `${fill}${pad}\n`;
      writeFileSync(t.path, at);
      expect((await t.run(["add", text])).code).toBe(0);
      const stored = readFileSync(t.path, "utf8");
      expect(stored).toBe(`${at}${line}`);
      expect(Buffer.byteLength(stored)).toBe(DECISIONS_MAX_BYTES);
      // One byte under the limit after the add: accepted.
      const under = `${fill}${pad.slice(1)}\n`;
      writeFileSync(t.path, under);
      expect((await t.run(["add", text])).code).toBe(0);
      expect(Buffer.byteLength(readFileSync(t.path, "utf8"))).toBe(DECISIONS_MAX_BYTES - 1);
    });
  }
});

describe("devd decision remove", () => {
  test("removes the one recorded line and nothing else", async () => {
    const t = setup();
    const a = "- Hand written.\n";
    const b = recorded("Cap is 3.", "d-aaaaaaaa");
    const c = recorded("Weekdays.", "d-dddddddd");
    writeFileSync(t.path, a + b + c);
    expect(await t.run(["remove", "d-aaaaaaaa"])).toEqual({
      code: 0,
      out: "removed d-aaaaaaaa: Cap is 3.\n",
      err: "",
    });
    expect(readFileSync(t.path, "utf8")).toBe(a + c);
    const again = await t.run(["remove", "d-aaaaaaaa"]);
    expect(again.code).toBe(1);
    expect(again.err).toBe(`devd decision: no decision d-aaaaaaaa in ${t.path}\n`);
  });

  test("a tag that is not at the line end is not a recorded line", async () => {
    const t = setup();
    const text = "- Keep (decision d-bbbbbbbb, added 2026-10-01) as it is, says the owner.\n";
    writeFileSync(t.path, text);
    const r = await t.run(["remove", "d-bbbbbbbb"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`devd decision: no decision d-bbbbbbbb in ${t.path}\n`);
    expect(readFileSync(t.path, "utf8")).toBe(text);
  });

  test("two lines with one id are refused", async () => {
    const t = setup();
    const text = recorded("One.", "d-cccccccc") + recorded("Two.", "d-cccccccc");
    writeFileSync(t.path, text);
    const r = await t.run(["remove", "d-cccccccc"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(
      `devd decision: 2 lines hold decision d-cccccccc in ${t.path}; edit the file by hand\n`,
    );
    expect(readFileSync(t.path, "utf8")).toBe(text);
  });
});

describe("devd decision writes", () => {
  test("a failed rename leaves the file and no temp file", async () => {
    const t = setup();
    writeFileSync(t.path, "hand\n");
    const files: DecisionFiles = {
      writeTemp: (p, text) => writeFileSync(p, text),
      rename: () => {
        throw new Error("EXDEV");
      },
      remove: (p) => unlinkSync(p),
    };
    const r = await t.run(["add", "Z."], files, EM, true);
    expect(r.code).toBe(1);
    expect(readFileSync(t.path, "utf8")).toBe("hand\n");
    expect(readdirSync(t.dir).filter((f) => f.includes("tmp"))).toEqual([]);
  });

  test("each change is logged with its id", async () => {
    const t = setup();
    const id = idOf("L.", 0);
    expect((await t.run(["add", "L."])).code).toBe(0);
    expect((await t.run(["remove", id])).code).toBe(0);
    const lines = readFileSync(join(t.dir, "devd.log"), "utf8").trim().split("\n");
    const records = lines.map((l) => {
      const { at: _at, ...rest } = JSON.parse(l);
      return LogRecord.parse(rest);
    });
    expect(records).toEqual([
      { kind: "decision", op: "add", id },
      { kind: "decision", op: "remove", id },
    ]);
  });
});

describe("devd decision usage", () => {
  test("a missing or unknown subcommand and a missing id are usage errors", async () => {
    const t = setup();
    for (const args of [[], ["list"], ["remove"], ["add"]]) {
      const r = await t.run(args);
      expect(r.code).toBe(2);
      expect(r.err.startsWith("devd decision: usage:")).toBe(true);
    }
  });

  test("the router usage lists the command, and the SessionStart hook prints a new decision", async () => {
    const t = setup();
    const help = await t.exec(["--help"]);
    expect(help.out.split("\n")).toContainEqual(expect.stringMatching(/^ {2}decision add/));
    expect((await t.run(["add", "Deploy only on weekdays."])).code).toBe(0);
    const hook = await t.exec(
      ["hook", "SessionStart"],
      undefined,
      EM,
      JSON.stringify({ source: "startup" }),
    );
    const out = hook.out;
    expect(out).toContain("Deploy only on weekdays.");
  });
});
