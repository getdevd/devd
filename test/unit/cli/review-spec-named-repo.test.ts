import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";

// Loaded here so a base without the change fails by assertion, not by a load error.
const names = await import("../../../src/cli/review-spec-names.ts").catch(() => null);

const REPOS: Record<string, Record<string, string>> = {
  "/w/main": { "src/a.ts": "export const aOnly_name = 1;\n" },
  "/w/a": { "lib/in-a.ts": "export const x = 1;\n" },
  "/w/b": { "lib/in-b.ts": "export const y = 1;\n" },
  "/w/other": { "lib/x.ts": "export const z = 1;\n" },
};

const config = Config.parse({
  projects: {
    p: {
      repo: "/w/main",
      repos: {
        main: { path: "/w/main" },
        a: { path: "/w/a" },
        b: { path: "/w/b" },
        other: { path: "/w/other" },
        gone: { path: "/w/gone" },
      },
    },
  },
});

async function run(text: string, cfg: Config = config) {
  const errs: string[] = [];
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {},
    cwd: "/w/main",
    out: () => {},
    err: (s) => {
      errs.push(s);
    },
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => async (req) => {
      const files = REPOS[req.cwd];
      const out = files === undefined ? null : fakeNameGit(files)(req.args);
      return ok({ exitCode: out === null ? 128 : 0, stdout: out ?? "", stderr: "" });
    },
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  expect(names?.checkedNames).toBeDefined();
  const r = await names?.checkedNames(deps, cfg, "/h", text, "p");
  if (r === undefined) throw new Error("checkedNames is not exported");
  return r;
}

test("a name that exists only in the named repo passes", async () => {
  const r = await run("Repo: other\n\n1. [unit] Edit `lib/x.ts`.\n");
  expect(r.findings).toEqual([]);
  expect(r.found).toContain("lib/x.ts");
});

test("a name missing in the named repo is a finding that names the repo", async () => {
  const r = await run("Repo: other\n\n1. [unit] Edit `lib/gone.ts`.\n");
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toContain("`lib/gone.ts`");
  expect(r.findings[0]).toContain("`other`");
});

// A card with no Repo line is read in every configured checkout of the project, so a map
// without the unreadable one gives names findings only.
const readable = Config.parse({
  projects: {
    p: {
      repo: "/w/main",
      repos: { main: { path: "/w/main" }, a: { path: "/w/a" }, b: { path: "/w/b" } },
    },
  },
});

test("a card with no Repo line is checked against the project checkouts", async () => {
  const ok1 = await run("1. [unit] Edit `src/a.ts`.\n", readable);
  expect(ok1.findings).toEqual([]);
  const bad = await run("1. [unit] Edit `lib/x.ts`.\n", readable);
  expect(bad.findings).toHaveLength(1);
  expect(bad.findings[0]).not.toContain("`other`");
});

test("an unreadable named repo gives one finding and no per-name finding", async () => {
  const r = await run("Repo: gone\n\n1. [unit] Edit `lib/a.ts` and `lib/b.ts`.\n");
  expect(r.findings).toHaveLength(1);
  expect(r.findings[0]).toContain("repo not readable");
  expect(r.findings[0]).toContain("`gone`");
});

test("a criterion repo line wins over the card Repo line", async () => {
  const head = "Repo: a\n\n";
  const inB = await run(`${head}1. [unit] Edit \`lib/in-b.ts\`.\n   repo: b\n`);
  expect(inB.findings).toEqual([]);
  const inA = await run(`${head}1. [unit] Edit \`lib/in-a.ts\`.\n   repo: b\n`);
  expect(inA.findings).toHaveLength(1);
  expect(inA.findings[0]).toContain("`lib/in-a.ts`");
  expect(inA.findings[0]).toContain("`b`");
});

test("a prose mention of repo: inside a criterion does not pick the repo", async () => {
  const r = await run("Repo: a\n\n1. [unit] Edit `lib/in-a.ts`, see the repo: b notes.\n");
  expect(r.findings).toEqual([]);
});
