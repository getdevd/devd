import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import type { VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const NEW = "test/integration/cli/new-thing.test.ts";
const OTHER = "cli/other.test.ts";
const dir = "test/integration";

type Mod = typeof import("../../../src/cli/verify.ts");
/** Loads the code under test inside the test, so a base without it fails by assertion. */
async function load(): Promise<Mod> {
  const mod = await import("../../../src/cli/verify.ts");
  expect(mod.rowScope).toBeDefined();
  expect(mod.rowScopeLine).toBeDefined();
  return mod;
}

let cwd: string;
/** The default branch as a fake: the files it holds and the table texts it has. */
let baseFiles: string[];
let baseTables: Record<string, string>;
const git: GitRunner = async ({ args }) => {
  const out = (exitCode: number, stdout = "") => ok({ exitCode, stdout, stderr: "" });
  if (args[0] === "rev-parse") return out(0, "abc\n");
  const path = (args.at(-1) ?? "").replace(/^[^:]*:/, "");
  if (args[0] === "cat-file") return out(baseFiles.includes(path) ? 0 : 1);
  if (args[0] === "show") return out(0, baseTables[path] ?? "");
  return out(1);
};

function writeRows(rows: { manifest: Record<string, number>; budgets: Record<string, number> }) {
  mkdirSync(join(cwd, dir), { recursive: true });
  const manifest = Object.entries(rows.manifest).map(([file, budget_s]) => ({
    file,
    why: "w",
    budget_s,
  }));
  const budgets = Object.fromEntries(
    Object.entries(rows.budgets).map(([k, n]) => [k, { old: n, p95_ms: 1, new: n }]),
  );
  writeFileSync(join(cwd, dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(cwd, dir, "budgets-4core.json"), JSON.stringify(budgets, null, 2));
}

beforeEach(() => {
  cwd = tempDir("row-scope-");
  writeRows({ manifest: { [OTHER]: 5 }, budgets: { [OTHER]: 5 } });
  baseFiles = [`${dir}/${OTHER}`];
  baseTables = {
    [`${dir}/manifest.json`]: readFileSync(join(cwd, dir, "manifest.json"), "utf8"),
    [`${dir}/budgets-4core.json`]: readFileSync(join(cwd, dir, "budgets-4core.json"), "utf8"),
  };
});

describe("rows for a new integration test file", () => {
  test("its own manifest and budget rows are allowed and named", async () => {
    writeRows({
      manifest: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
      budgets: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
    });
    const scope = await (await load()).rowScope([NEW], git, cwd);
    expect(scope?.refused).toEqual([]);
    expect(scope?.allowed).toEqual([
      "manifest.json:cli/new-thing.test.ts",
      "budgets-4core.json:cli/new-thing.test.ts",
    ]);
    const line = (await load()).rowScopeLine(
      "MOX-1",
      scope ?? { files: [], allowed: [], refused: [] },
    );
    expect(line).toContain(NEW);
    expect(line).toContain("budgets-4core.json:cli/new-thing.test.ts");
  });

  test("a changed row of another file is refused", async () => {
    writeRows({
      manifest: { [OTHER]: 50, "cli/new-thing.test.ts": 9 },
      budgets: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
    });
    const scope = await (await load()).rowScope([NEW], git, cwd);
    expect(scope?.refused).toEqual(["manifest.json:cli/other.test.ts"]);
  });

  test("a card with no new integration test file gets no scope", async () => {
    expect(await (await load()).rowScope(["src/cli/verify.ts"], git, cwd)).toBeNull();
    expect(await (await load()).rowScope(null, git, cwd)).toBeNull();
    // A listed integration file that main already holds is not new.
    expect(await (await load()).rowScope([`${dir}/${OTHER}`], git, cwd)).toBeNull();
  });
});

describe("devd verify on a card with a new integration test file", () => {
  const CARD = "MOX-2";
  let ran: number;

  async function verify() {
    const home = tempDir("row-scope-home-");
    mkdirSync(join(home, ".devd"));
    const check = join(home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
    const clock = new FakeClock(1_000);
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    s.value.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: "c",
      title: "t",
      description: `Goal.\n\n## Files\n\n- \`${NEW}\`\n`,
      saved_at: 1,
    });
    s.value.insertSession({
      session_id: "s-eng",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: LinearId.parse(CARD),
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: "s-eng",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    s.value.close();
    let out = "";
    let err = "";
    const never = (what: string) => () => {
      throw new Error(`devd verify never reaches ${what}`);
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-eng" },
      cwd: markCheckout(cwd),
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: () => git,
      codeHost: never("a code host"),
      readStdin: async () => "",
      verifyCard: async (): Promise<VerifyOutcome> => {
        ran += 1;
        return { result: null, error: null };
      },
    };
    const code = await main(["verify", "--card", CARD, "--check", check], deps);
    return { code, out, err };
  }

  beforeEach(() => {
    ran = 0;
  });

  test("its own rows pass and the output names the file and the rows", async () => {
    writeRows({
      manifest: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
      budgets: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
    });
    const res = await verify();
    expect(res.code).toBe(0);
    expect(ran).toBe(1);
    expect(res.out).toContain(NEW);
    expect(res.out).toContain("manifest.json:cli/new-thing.test.ts");
    expect(res.out).toContain("budgets-4core.json:cli/new-thing.test.ts");
  });

  test("a manifest row of another file is refused and nothing runs", async () => {
    writeRows({
      manifest: { [OTHER]: 50, "cli/new-thing.test.ts": 9 },
      budgets: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
    });
    const res = await verify();
    expect(res.code).not.toBe(0);
    expect(ran).toBe(0);
    expect(res.err).toContain("manifest.json:cli/other.test.ts");
  });

  test("a budget row of another file is refused and nothing runs", async () => {
    writeRows({
      manifest: { [OTHER]: 5, "cli/new-thing.test.ts": 9 },
      budgets: { [OTHER]: 50, "cli/new-thing.test.ts": 9 },
    });
    const res = await verify();
    expect(res.code).not.toBe(0);
    expect(ran).toBe(0);
    expect(res.err).toContain("budgets-4core.json:cli/other.test.ts");
  });
});
