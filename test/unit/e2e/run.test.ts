import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Run } from "../../../scripts/e2e/fixture.ts";
import { seedStore } from "../../../scripts/e2e/seed-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7";
const FIXTURES = join(import.meta.dir, "../../../scripts/e2e/fixtures");

type Mod = typeof import("../../../scripts/e2e/run.ts");

async function load(): Promise<Mod> {
  const mod = await import("../../../scripts/e2e/run.ts").catch(() => null);
  expect(mod?.runCli).toBeDefined();
  if (mod === null) throw new Error("run.ts is missing");
  return mod;
}

function forkEnv(): Record<string, string | undefined> {
  return { DEVD_E2E_FORK: "fork-owner/hono" };
}

function setup(manifest?: Record<string, unknown>) {
  const dir = tempDir("run-cli-");
  const fixtures = join(dir, "fixtures");
  mkdirSync(join(dir, "hidden"), { recursive: true });
  mkdirSync(fixtures);
  writeFileSync(join(dir, "hidden", "hono-run.check.ts"), "// check\n");
  const base = JSON.parse(readFileSync(join(FIXTURES, "hono.json"), "utf8"));
  writeFileSync(join(fixtures, "hono.json"), JSON.stringify(manifest ?? base));
  const prompt = join(dir, "prompt.txt");
  writeFileSync(prompt, "do the card");
  const bin = join(dir, "bin");
  writeFileSync(bin, "b");
  const calls: string[][] = [];
  const created: { title: string; description: string }[] = [];
  const claudeSeen: { argv: string[]; timeout_s: number | undefined; records: string[] }[] = [];
  const remote: Run = async (full, opts) => {
    calls.push(full);
    const argv = full[0] === "env" && full[1]?.startsWith("HOME=") ? full.slice(2) : full;
    if (argv.includes("claude")) {
      const rd = join(dir, "records");
      const names = existsSync(rd)
        ? readdirSync(rd).filter((n) => n.endsWith(".json") && !n.includes("report"))
        : [];
      claudeSeen.push({
        argv,
        timeout_s: opts?.timeout_s,
        records: names.map((n) => readFileSync(join(rd, n), "utf8")),
      });
    }
    const ok = { exit: 0, stdout: "", stderr: "", seconds: 1 };
    if (argv[1] === "ls-remote" && argv.includes("--symref")) {
      return { ...ok, stdout: "ref: refs/heads/main\tHEAD\nabc\tHEAD\n" };
    }
    if (argv[1] === "ls-remote") return { ...ok, stdout: `${SHA}\trefs/heads/main\n` };
    if (argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
    return ok;
  };
  const tracker = {
    createCard: async (input: {
      title: string;
      description: string;
    }): Promise<{ ok: true; value: { id: string } }> => {
      created.push(input);
      return { ok: true, value: { id: "MOX-1" } };
    },
  };
  let n = 0;
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const deps = {
    env: forkEnv(),
    remote: () => remote,
    local: remote,
    tracker: () => tracker,
    readCard: async () => ({ done: true }),
    fetchStore: async (_run: Run, _remote: string, local: string) => {
      rmSync(local, { force: true });
      seedStore(local, { card: "MOX-1", commit: SHA, tree: SHA });
    },
    newId: () => ids[n++] ?? "33333333-3333-4333-8333-333333333333",
    fixturesDir: fixtures,
    cardFor: async (_f: string, id: string) => ({ title: `T ${id}`, body: `B ${id}` }),
  };
  const full = [
    "--machine",
    "m1",
    "--fixture",
    "hono",
    "--prompt",
    prompt,
    "--root",
    join(dir, "root"),
    "--records",
    join(dir, "records"),
    "--project",
    "P",
    "--binary",
    bin,
    "--installer",
    bin,
    "--plugin",
    bin,
  ];
  return { dir, deps, calls, created, full, claudeSeen };
}

describe("run.ts", () => {
  test("reset clears the HOME and force-pushes only the fork", async () => {
    const { runCli } = await load();
    const s = setup();
    const out: string[] = [];
    const code = await runCli([...s.full, "--reset-only"], s.deps, (x) => out.push(x));
    expect(code).toBe(0);
    const flat = s.calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.startsWith("rm -rf") && c.endsWith("/home"))).toBe(true);
    const push = s.calls.find((c) => c.includes("push"));
    expect(push).toBeDefined();
    expect(push).toContain("--force");
    expect(push?.some((a) => a.includes("honojs"))).toBe(false);
    expect(push).toContain("https://github.com/fork-owner/hono.git");
    expect(push).toContain(`${SHA}:refs/heads/main`);
    expect(flat.some((c) => c.includes("honojs"))).toBe(false);
    expect(s.created.length).toBe(0);
  });

  test("no fork is refused before any ssh call; the flag wins over the env var", async () => {
    const { runCli } = await load();
    const s = setup();
    s.deps.env = {};
    const out: string[] = [];
    expect(await runCli([...s.full, "--reset-only"], s.deps, (x) => out.push(x))).toBe(1);
    expect(out.join()).toContain("no fork");
    expect(s.calls.length).toBe(0);
    const t = setup();
    expect(
      await runCli([...t.full, "--reset-only", "--fork", "/x/bare.git"], t.deps, () => {}),
    ).toBe(0);
    const push = t.calls.find((c) => c.includes("push"));
    expect(push).toContain("/x/bare.git");
    expect(t.calls.some((c) => c.join(" ").includes("fork-owner"))).toBe(false);
  });

  test("no tracked file under scripts/e2e names a fork or a non-upstream repo", () => {
    const root = join(FIXTURES, "..");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
      );
    for (const f of walk(root)) {
      const text = readFileSync(f, "utf8");
      if (f.endsWith(".json")) expect(text).not.toContain('"fork"');
      const quoted = [...text.matchAll(/["']([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)["']/g)].map(
        (m) => m[1] ?? "",
      );
      const allowed = ["honojs/hono", "pallets/click", "sindresorhus/ky", "owner/name"];
      expect(quoted.filter((q) => !allowed.includes(q))).toEqual([]);
      // Backtick names, anywhere in the text, including inside strings.
      const bare = text;
      const ticked = [...bare.matchAll(/`([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)`/g)].map(
        (m) => m[1] ?? "",
      );
      const cardPaths: Record<string, string> = {
        "cards/hono.ts": "src/run-app.ts",
        "cards/ky.ts": "source/run-url.ts",
      };
      const own = Object.entries(cardPaths).find(([k]) => f.endsWith(k))?.[1];
      expect(ticked.filter((q) => !allowed.includes(q) && q !== own)).toEqual([]);
      const hits = [...text.matchAll(/github\.com\/([\w.-]+)\//g)].map((m) => m[1]);
      expect(hits.filter((h) => h !== "honojs" && h !== "pallets" && h !== "sindresorhus")).toEqual(
        [],
      );
    }
  });

  test("the fork may not be the upstream repo, and a local path needs --reset-only", async () => {
    const { runCli, isUpstream } = await load();
    expect(isUpstream("https://github.com/honojs/hono.git", "honojs/hono")).toBe(true);
    expect(isUpstream("HonoJS/hono", "honojs/hono")).toBe(true);
    for (const u of [
      "https://user@github.com/honojs/hono.git",
      "git@github.com:honojs/hono.git",
      "ssh://git@github.com/honojs/hono",
      "https://www.github.com/honojs/hono/",
    ]) {
      expect(isUpstream(u, "honojs/hono")).toBe(true);
    }
    expect(isUpstream("fork-owner/hono", "honojs/hono")).toBe(false);
    const s = setup();
    const out: string[] = [];
    const up = [...s.full, "--reset-only", "--fork", "honojs/hono"];
    expect(await runCli(up, s.deps, (x) => out.push(x))).toBe(1);
    expect(out.join()).toContain("upstream");
    expect(s.calls.some((c) => c.includes("push"))).toBe(false);
    const t = setup();
    const o2: string[] = [];
    expect(await runCli([...t.full, "--fork", "/x/bare.git"], t.deps, (x) => o2.push(x))).toBe(1);
    expect(o2.join()).toContain("--reset-only");
    expect(t.calls.length).toBe(0);
  });

  test("every command after the home reset runs with the trial HOME", async () => {
    const { runCli } = await load();
    const s = setup();
    expect(await runCli(s.full, s.deps, () => {})).toBe(0);
    const i = s.calls.findIndex((c) => c[0] === "mkdir");
    const after = s.calls.slice(i + 1);
    expect(after.length).toBeGreaterThan(5);
    for (const c of after) {
      expect(c[0]).toBe("env");
      expect(c[1]).toMatch(/^HOME=.*\/11111111-1111-4111-8111-111111111111\/home$/);
    }
  });

  test("a machine-side guard that refuses stops the delete", async () => {
    const { resetHome } = await load();
    const calls: string[][] = [];
    const run: Run = async (argv) => {
      calls.push(argv);
      return { exit: argv[0] === "sh" ? 1 : 0, stdout: "", stderr: "", seconds: 0 };
    };
    await expect(resetHome(run, join(tempDir("g-"), "home"))).rejects.toThrow("on the machine");
    expect(calls.some((c) => c[0] === "rm")).toBe(false);
  });

  test("the prompt runs with the manifest limit after the record holds the run id and hashes", async () => {
    const { runCli } = await load();
    const s = setup();
    expect(await runCli(s.full, s.deps, () => {})).toBe(0);
    const id = "11111111-1111-4111-8111-111111111111";
    const clone = s.calls.find((c) => c.includes("clone") && !c.includes("--no-checkout"));
    expect(clone?.at(-2)).toBe("https://github.com/fork-owner/hono.git");
    const seen = s.claudeSeen;
    expect(seen.length).toBe(1);
    expect(seen[0]?.timeout_s).toBe(600);
    expect(seen[0]?.argv).toContain("claude");
    expect(seen[0]?.argv).toContain("-p");
    expect(seen[0]?.argv).toContain("do the card");
    const hash = createHash("sha256").update("b").digest("hex");
    const rec = JSON.parse(seen[0]?.records[0] ?? "{}");
    expect(rec.run_id).toBe(id);
    expect(rec.candidate).toEqual({
      binary_sha256: hash,
      installer_sha256: hash,
      plugin_sha256: hash,
      machine: "m1",
    });
    expect(s.created[0]?.title).toContain(id);
    expect(s.created[0]?.description).toContain(id);
    const report = JSON.parse(readFileSync(join(s.dir, "records", `${id}.report.json`), "utf8"));
    expect(report.run_id).toBe(id);
    expect(report.provenance.binary_sha256).toBe(hash);
  });

  test("a retry reuses the run id in every artifact; a new trial gets another", async () => {
    const { runCli } = await load();
    const s = setup();
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const read = (id: string) => ({
      rec: JSON.parse(readFileSync(join(s.dir, "records", `${id}.json`), "utf8")),
      rep: JSON.parse(readFileSync(join(s.dir, "records", `${id}.report.json`), "utf8")),
    });
    expect(await runCli(s.full, s.deps, () => {})).toBe(0);
    expect(await runCli([...s.full, "--run-id", id1], s.deps, () => {})).toBe(0);
    expect(s.created.length).toBe(1);
    expect(read(id1).rec.run_id).toBe(id1);
    expect(read(id1).rep.run_id).toBe(id1);
    expect(s.claudeSeen.length).toBe(2);
    expect(await runCli(s.full, s.deps, () => {})).toBe(0);
    expect(s.created.length).toBe(2);
    const second = s.created[1];
    expect(second?.title).toContain(id2);
    expect(second?.description).toContain(id2);
    expect(second?.title).not.toContain(id1);
    expect(second?.description).not.toContain(id1);
    expect(read(id2).rec.run_id).toBe(id2);
    expect(read(id2).rep.run_id).toBe(id2);
    expect(JSON.stringify(read(id2))).not.toContain(id1);
  });

  test("a reset aimed at a non-disposable path or the devd store is refused", async () => {
    const { resetHome } = await load();
    const run: Run = async () => ({ exit: 0, stdout: "", stderr: "", seconds: 0 });
    const home = homedir();
    await expect(resetHome(run, join(home, ".devd", "x"))).rejects.toThrow("not disposable");
    await expect(resetHome(run, join(home, ".devd"))).rejects.toThrow("not disposable");
    await expect(resetHome(run, "/etc/foo")).rejects.toThrow("not disposable");
  });
});
