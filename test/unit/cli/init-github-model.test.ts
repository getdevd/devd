import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Fail = "gh" | "auth" | "push" | "name" | "email";

async function load() {
  const mod = await import("../../../src/cli/init.ts").catch(() => null);
  expect(mod?.initCommand).toBeDefined();
  expect(mod?.DEFAULT_CLAUDE_MODEL).toBeDefined();
  if (mod === null) throw new Error("init.ts did not load");
  return mod;
}

function setup(opts: { fail?: Fail; repo?: boolean | string; config?: object }) {
  const home = tempDir();
  acceptBypassMode(home);
  const dir = join(home, ".devd");
  mkdirSync(dir, { recursive: true });
  const projects =
    opts.repo === false
      ? {}
      : { p: { repo: typeof opts.repo === "string" ? opts.repo : "/r/acme/widgets" } };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ projects, operator: { enabled: false }, ...(opts.config ?? {}) }),
  );
  const calls: string[] = [];
  const bad = { code: 1, stdout: "" };
  const replies: Record<string, { code: number | null; stdout: string }> = {
    "gh auth token": { code: 0, stdout: "ghp_FAKESECRETTOKEN" },
    "gh api": { code: 0, stdout: JSON.stringify({ permissions: { push: opts.fail !== "push" } }) },
    ...(opts.fail === "gh" ? { "gh --version": { code: null, stdout: "" } } : {}),
    ...(opts.fail === "auth" ? { "gh auth status": bad } : {}),
    ...(opts.fail === "name" ? { "git config user.name": bad } : {}),
    ...(opts.fail === "email" ? { "git config user.email": bad } : {}),
  };
  const runner: InitRunner = {
    os: "linux",
    has: (t) => !(opts.fail === "gh" && t === "gh"),
    claudeLoggedIn: async () => true,
    run: async (argv) => {
      const cmd = argv.join(" ");
      calls.push(cmd);
      if (cmd.includes("remote get-url") && argv[2]?.startsWith("/r/")) {
        return { code: 0, stdout: `git@github.com:${argv[2]?.replace("/r/", "")}.git\n` };
      }
      const fixed = replies[cmd.startsWith("gh api ") ? "gh api" : cmd];
      return fixed ?? { code: 0, stdout: "x\n" };
    },
  };
  let out = "";
  const base = depsFor(
    {
      home,
      clock: new FakeClock(1_000),
      env: { GH_TOKEN: "ghp_ENVSECRETTOKEN", PATH: "/opt/bin:/usr/bin" },
    },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = { ...base, ...schedulerDeps(), initRunner: runner };
  return {
    home,
    dir,
    calls,
    out: () => out,
    go: async () => (await load()).initCommand([], deps),
  };
}

const CASES: [Fail, string][] = [
  ["gh", "apt-get install -y gh"],
  ["auth", "gh auth login"],
  ["push", "push access"],
  ["name", "user.name"],
  ["email", "user.email"],
];

for (const [fail, text] of CASES) {
  test(`init names one instruction and exits non-zero when ${fail} fails`, async () => {
    const s = setup({ fail });
    expect(await s.go()).not.toBe(0);
    const lines = s
      .out()
      .split("\n")
      .slice(7)
      .filter((l) => l !== "" && !l.startsWith("sandbox ") && !l.includes("browser"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(text);
  });
}

test("init runs the five checks and prints no instruction when all pass", async () => {
  const s = setup({});
  expect(await s.go()).toBe(0);
  expect(s.calls.filter((c) => !c.startsWith("sh -c "))).toEqual([
    "bwrap --ro-bind / / true",
    "gh --version",
    "gh auth status",
    "git -C /r/acme/widgets remote get-url origin",
    "gh api repos/acme/widgets",
    "git config user.name",
    "git config user.email",
  ]);
  expect(
    s
      .out()
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("sandbox ") && !l.includes("browser")),
  ).toHaveLength(7);
});

test("init with no repo set prints one line and skips the api check", async () => {
  const s = setup({ repo: false });
  expect(await s.go()).toBe(0);
  expect(s.calls.some((c) => c.startsWith("gh api"))).toBe(false);
  expect(
    s
      .out()
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("sandbox ") && !l.includes("browser")),
  ).toHaveLength(8);
});

test("init skips the push check for a repo value that is not owner/name", async () => {
  for (const repo of ["/srv/checkout/widgets", "widgets", "./acme/widgets", "a/b/c"]) {
    const s = setup({ repo });
    expect(await s.go()).toBe(0);
    expect(s.calls.some((c) => c.startsWith("gh api"))).toBe(false);
  }
});

test("init stores no token under the home", async () => {
  const s = setup({});
  await s.go();
  for (const f of readdirSync(s.home, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const text = readFileSync(join(f.parentPath, f.name), "utf8");
    expect(text).not.toContain("FAKESECRETTOKEN");
    expect(text).not.toContain("ENVSECRETTOKEN");
  }
});

test("init writes the default model, keeps a set one, and the result loads", async () => {
  const { DEFAULT_CLAUDE_MODEL } = await load();
  const { loadConfig } = await import("../../../src/core/config.ts");
  const s = setup({});
  await s.go();
  const written = loadConfig(join(s.dir, "config.json"));
  expect(written.ok && written.value.claude_model).toBe(DEFAULT_CLAUDE_MODEL);
  expect(written.ok && written.value.projects?.p?.repo).toBe("/r/acme/widgets");

  const kept = setup({ config: { claude_model: "my-model" } });
  await kept.go();
  const k = loadConfig(join(kept.dir, "config.json"));
  expect(k.ok && k.value.claude_model).toBe("my-model");
});
