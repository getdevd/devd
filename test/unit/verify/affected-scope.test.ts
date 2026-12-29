import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { describeConfigError, loadRepoConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const GLOBS = ["test/**/*.test.ts"];
const TRACKED = ["src/a.ts", "docs/x.md", "test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

type Rig = {
  /** What `affected_cmd` prints, or its exit code. */
  affected?: string | { exit: number } | ((root: string) => string);
  /** Make the diff command fail. */
  diffFails?: boolean;
  /** Make the lint command fail. */
  lintFails?: boolean;
  /** Config `verify.affected_cmd`; default set. */
  noAffectedCmd?: boolean;
  buildOnly?: boolean;
  check: unknown;
  config?: Record<string, unknown>;
  verifyInputs?: Record<string, string>;
  requireFreshFull?: boolean;
  /** Make the card one of several repos, this repo having this key. */
  repoKey?: string;
};

type Answer = { out: string; code: number };

/** The answers of the git stub, by the first git argument. */
function gitOut(args: string[], root: string, diffFails: boolean): Answer {
  const verb = args[0];
  if (verb === "merge-base") return { out: BASE, code: 0 };
  if (verb === "ls-tree") return { out: TRACKED.join("\0"), code: 0 };
  if (verb === "diff" && args.includes("--name-only")) {
    return diffFails ? { out: "", code: 1 } : { out: "docs/x.md\0src/a.ts\0", code: 0 };
  }
  if (verb !== "rev-parse") return { out: "", code: 0 };
  return revParse(args, root);
}

function revParse(args: string[], root: string): Answer {
  if (args.includes("--show-toplevel")) return { out: root, code: 0 };
  if (args.includes("--git-common-dir")) return { out: join(root, ".git"), code: 0 };
  if (args.includes("--quiet")) return { out: "", code: 0 };
  if (!args.includes("HEAD^{tree}")) return { out: HEAD, code: 0 };
  return { out: args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE, code: 0 };
}

function rig(setup: Rig) {
  const root = tempDir("affected-scope-");
  const home = tempDir("affected-scope-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const verify: Record<string, unknown> = {
    targeted_cmd: "stub-targeted {files}",
    test_globs: GLOBS,
    ...(setup.noAffectedCmd === true ? {} : { affected_cmd: "stub-affected {files}" }),
  };
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ...(setup.buildOnly === true ? { build_only: ["stub-build"] } : {}),
      verify: { ...verify, fix_check_cmd: "stub-proof {files}" },
      ...setup.config,
    }),
  );
  const calls: string[][] = [];
  const affectedOut = (): { out: string; code: number } => {
    const a = setup.affected;
    if (typeof a === "object") return { out: "", code: a.exit };
    return { out: typeof a === "function" ? a(root) : (a ?? ""), code: 0 };
  };
  const answer = (cmd: string, args: string[]) => {
    if (cmd === "git") return gitOut(args, root, setup.diffFails === true);
    calls.push([cmd, ...args]);
    if (cmd === "stub-lint" && setup.lintFails === true) return { out: "", code: 1 };
    return cmd === "stub-affected" ? affectedOut() : { out: "", code: 0 };
  };
  const stream = (t: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(t));
        c.close();
      },
    });
  const spawn = (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    const { out, code } = answer(cmd, args);
    return {
      pid: 2_147_483_646,
      stdin: { write() {}, end() {} },
      stdout: stream(out),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  };
  Reflect.set(Bun, "spawn", spawn);
  const clock = new FakeClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const checkPath = join(home, "check.json");
  writeFileSync(checkPath, JSON.stringify(setup.check));
  const run = (stage: VerifyStage = "static") =>
    verifyCard(
      { card: CARD, cwd: root, stage, ...(stage === "static" ? { checkPath } : {}) },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
        reviewPassed: async () => true,
        ...(setup.repoKey === undefined
          ? {}
          : {
              cardKey: async () =>
                ok({
                  baseCommit: BASE,
                  headTree: TREE,
                  parts: [
                    {
                      key: setup.repoKey ?? "",
                      repo: root,
                      baseCommit: BASE,
                      headTree: TREE,
                      landed: false,
                    },
                  ],
                }),
            }),
        ...(setup.verifyInputs === undefined ? {} : { verifyInputs: setup.verifyInputs }),
        ...(setup.requireFreshFull === true
          ? { snapshot: { source: root, gateId: "g", requireFreshFull: true } }
          : {}),
      },
    );
  return { calls, run, store: store.value, root };
}

const names = (calls: string[][]) => calls.map((c) => c[0]);
const targetedOf = (calls: string[][]) => calls.filter((c) => c[0] === "stub-targeted");
const lastAttempt = (r: ReturnType<typeof rig>) =>
  r.store.eventsOfKind("verify.attempt").at(-1)?.data ?? null;
const NO_BEHAVIOUR = { no_behaviour: "a docs change" };
const fix = (files: string[], targeted?: string[]) => ({
  fix_check: { test_files: files },
  ...(targeted === undefined ? {} : { targeted_tests: targeted }),
});

describe("repo config", () => {
  const load = (verify: unknown, extra: object = {}) => {
    const path = join(tempDir("affected-config-"), "config.json");
    writeFileSync(
      path,
      JSON.stringify({ lint: ["true"], test: ["true"], test_report: "r.xml", verify, ...extra }),
    );
    return loadRepoConfig(path);
  };
  const full = {
    affected_cmd: "bash affected.sh {files}",
    targeted_cmd: "bash run-some.sh {files}",
    test_globs: ["tests/*.test.sh"],
  };
  test("takes affected_cmd with {files} and the targeted keys", () => {
    expect(load(full).ok).toBe(true);
  });
  test("refuses affected_cmd without {files}", () => {
    const r = load({ ...full, affected_cmd: "bash affected.sh" });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(describeConfigError(r.error)).toContain("must hold the standalone token {files}");
  });
  test("refuses affected_cmd without test_globs", () => {
    const { test_globs: _g, ...rest } = full;
    const r = load(rest);
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(describeConfigError(r.error)).toContain(
        "verify.affected_cmd needs verify.targeted_cmd and verify.test_globs",
      );
  });
});

describe("stage 1 scope", () => {
  test("a build-only repo never runs affected_cmd", async () => {
    const r = rig({ buildOnly: true, check: NO_BEHAVIOUR, affected: "test/a.test.ts\n" });
    const out = await r.run();
    expect(out.error).toBeNull();
    expect(names(r.calls)).not.toContain("stub-affected");
    expect(lastAttempt(r)).not.toHaveProperty("scope");
  });

  test("runs the tests the diff affects for a no_behaviour check", async () => {
    const r = rig({ check: NO_BEHAVIOUR, affected: "test/a.test.ts\n" });
    const out = await r.run();
    expect(out.error).toBeNull();
    expect(names(r.calls)).toEqual(["stub-lint", "stub-affected", "stub-targeted"]);
    expect(r.calls[1]).toEqual(["stub-affected", "docs/x.md", "src/a.ts"]);
    expect(r.calls[2]).toEqual(["stub-targeted", "test/a.test.ts"]);
    expect(out.scope?.line).toBe("scope: affected: 1 test file(s) from 2 changed file(s)");
    expect(lastAttempt(r)).toMatchObject({ scope: "affected" });
  });

  test("without affected_cmd a fix_check with no targeted_tests still fails", async () => {
    const r = rig({ noAffectedCmd: true, check: fix(["test/b.test.ts"]) });
    const out = await r.run();
    expect(out.error?.kind).toBe("targeted-invalid");
    expect(lastAttempt(r)).toMatchObject({
      scope: "check",
      scope_reason: "no-affected-cmd",
      error_code: "targeted-invalid",
    });
    expect(out.scope?.line).toBeNull();
  });

  test("the affected list joins the check file's tests, absolute paths allowed", async () => {
    const r = rig({
      check: fix(["test/b.test.ts"]),
      affected: (root) => `test/a.test.ts\n${join(root, "test/b.test.ts")}\n`,
    });
    const out = await r.run();
    // The base proof of the stub has no test file to see: only the targeted call is judged.
    expect(out.error?.kind).not.toBe("targeted-invalid");
    expect(targetedOf(r.calls)).toEqual([["stub-targeted", "test/a.test.ts", "test/b.test.ts"]]);
  });

  test("an empty selection with a no_behaviour check runs no test command", async () => {
    const r = rig({ check: NO_BEHAVIOUR, affected: "" });
    const out = await r.run();
    expect(out.error).toBeNull();
    expect(names(r.calls)).toEqual(["stub-lint", "stub-affected"]);
    expect(out.scope?.line).toBe("scope: affected: 0 test file(s) from 2 changed file(s)");
  });
});

describe("an unknown scope runs what the check file names", () => {
  const cases: [string, Partial<Rig>, string][] = [
    ["selector exit 1", { affected: { exit: 1 } }, "selector-failed (exit 1)"],
    ["selector says ALL", { affected: "ALL\n" }, "selector-said-all"],
    ["path outside the globs", { affected: "vendor/x.ts\n" }, "not-a-test-file vendor/x.ts"],
    ["absolute path outside", { affected: "/etc/passwd\n" }, "not-a-test-file /etc/passwd"],
    ["diff fails", { affected: "test/a.test.ts\n", diffFails: true }, "changed-files-unknown"],
  ];
  for (const [name, extra, reason] of cases) {
    test(name, async () => {
      const r = rig({
        check: fix(["test/b.test.ts"], ["test/c.test.ts", "test/b.test.ts"]),
        ...extra,
      });
      const out = await r.run();
      expect(out.error?.kind).not.toBe("targeted-invalid");
      expect(targetedOf(r.calls)).toEqual([["stub-targeted", "test/b.test.ts", "test/c.test.ts"]]);
      expect(names(r.calls)).not.toContain("stub-test");
      expect(out.scope?.line).toBe(`scope: check: ${reason}`);
      expect(lastAttempt(r)).toMatchObject({ scope: "check", scope_reason: reason });
    });
    test(`${name}, no_behaviour with no targeted_tests runs no test command`, async () => {
      const r = rig({ check: NO_BEHAVIOUR, ...extra });
      const out = await r.run();
      expect(out.error).toBeNull();
      expect(names(r.calls)).not.toContain("stub-targeted");
      expect(names(r.calls)).not.toContain("stub-test");
    });
  }

  test("a known scope keeps the check's own tests", async () => {
    const r = rig({
      check: fix(["test/b.test.ts"], ["test/c.test.ts"]),
      affected: "test/a.test.ts\n",
    });
    await r.run();
    expect(targetedOf(r.calls)).toEqual([
      ["stub-targeted", "test/a.test.ts", "test/b.test.ts", "test/c.test.ts"],
    ]);
  });
});

describe("a full PASS is not run again on the same tree", () => {
  const twoRuns = async (extra: Partial<Rig> = {}) => {
    const r = rig({ check: NO_BEHAVIOUR, affected: "", ...extra });
    expect((await r.run("static")).error).toBeNull();
    expect((await r.run("full")).error).toBeNull();
    r.calls.length = 0;
    const second = await r.run("full");
    return { r, second };
  };

  test("the second full run runs no command and says so", async () => {
    const { r, second } = await twoRuns();
    expect(second.error).toBeNull();
    expect(second.fullReused).toBe(true);
    expect(r.calls).toEqual([]);
    expect(lastAttempt(r)).toMatchObject({ full_reused: true, stage: "full" });
  });

  test("a PASS made before the config set an e2e command is not reused", async () => {
    const r = rig({ check: NO_BEHAVIOUR, affected: "" });
    expect((await r.run("static")).error).toBeNull();
    expect((await r.run("full")).error).toBeNull();
    const path = join(r.root, ".devd", "config.json");
    const config = JSON.parse(await Bun.file(path).text());
    config.verify.e2e_cmd = "stub-e2e";
    writeFileSync(path, JSON.stringify(config));
    r.calls.length = 0;
    const out = await r.run("full");
    expect(out.fullReused).toBeUndefined();
    expect(names(r.calls)).toContain("stub-e2e");
  });

  test("a card with verify inputs runs it again", async () => {
    const { r } = await twoRuns({ verifyInputs: { A: "1" } });
    expect(names(r.calls)).toContain("stub-test");
  });

  test("requireFreshFull runs it again", async () => {
    const { r } = await twoRuns({ requireFreshFull: true });
    expect(names(r.calls)).toContain("stub-test");
  });

  test("a stored row of another repo key does not count", async () => {
    const r = rig({ check: NO_BEHAVIOUR, affected: "", repoKey: "repoA" });
    expect((await r.run("static")).error).toBeNull();
    const row = r.store.getVerification(CARD, BASE, TREE, "static", "repoA");
    if (row === null) throw new Error("no static row");
    r.store.putVerification({ ...row, result: row.result }, "full", "other");
    r.calls.length = 0;
    expect((await r.run("full")).error).toBeNull();
    expect(names(r.calls)).toContain("stub-test");
  });
});

describe("the Engineer role", () => {
  test("names verify.affected_cmd and says targeted_tests is optional with it", async () => {
    const text = await Bun.file(join(import.meta.dir, "../../../roles/engineer.md")).text();
    expect(text).toContain("verify.affected_cmd");
    expect(text).toContain("`targeted_tests` is optional");
  });
});

describe("early stage 1 ends and path text", () => {
  test("a lint failure with no affected_cmd still records the scope", async () => {
    const r = rig({ noAffectedCmd: true, lintFails: true, check: NO_BEHAVIOUR });
    expect((await r.run()).error?.kind).toBe("lint-failed");
    expect(lastAttempt(r)).toMatchObject({ scope: "check", scope_reason: "no-affected-cmd" });
  });

  test("a printed path keeps its whitespace", async () => {
    const { parseAffected } = await import("../../../src/verify/targeted.ts");
    expect(parseAffected).toBeDefined();
    const tracked = new Set(["test/a b .test.ts"]);
    const parsed = parseAffected("test/a b .test.ts\r\n\n", "/w", tracked, GLOBS);
    expect(parsed).toEqual({ known: true, files: ["test/a b .test.ts"] });
  });
});
