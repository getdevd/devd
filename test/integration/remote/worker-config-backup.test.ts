import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { localTransport, type Transport } from "../../../src/remote/transport.ts";
import { ensureWorkerProject } from "../../../src/remote/worker-project.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

function envOf(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

const VALID = JSON.stringify({ lint: ["true"], test: ["true"], test_report: "r.xml" });
const OLD = JSON.stringify({ agents: {}, verify: { lint_cmd: "x", test_cmd: "y" } });

async function world(worker: string, hq: string) {
  const dir = tempDir("worker-config-backup");
  const home = join(dir, "home");
  const clone = join(dir, "clone");
  mkdirSync(join(clone, ".devd"), { recursive: true });
  mkdirSync(join(home, ".devd"), { recursive: true });
  // A fixed clock for `date`, so two repairs always share one second.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "date"), "#!/bin/sh\necho 1700000000\n", { mode: 0o755 });
  const file = join(clone, ".devd", "config.json");
  writeFileSync(file, worker);
  const clock = new FakeClock();
  const local = localTransport({
    clock,
    logger: new MemoryLogger(clock),
    env: { ...envOf(), HOME: home, PATH: `${join(dir, "bin")}:${envOf().PATH ?? ""}` },
  });
  // hygiene-allow real-deadline: a kill limit for a local git init that ends at once.
  const git = await local.exec("w1", ["git", "init", "-q", clone], { timeoutMs: 5_000 });
  expect(git.ok && git.value.exitCode).toBe(0);
  const projects = { p1: { repo: clone } };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ projects, connections: {} }));
  const t: Transport = {
    exec: (m, a, o) => (a[0] === "devd" ? Promise.resolve(ran(0, "1.0.0")) : local.exec(m, a, o)),
  };
  const run = () =>
    ensureWorkerProject(t, {
      machine: "w1",
      project: "p1",
      repoPath: clone,
      hq: { projects },
      callMs: 5_000,
      repoConfig: () => hq,
    });
  const backups = () =>
    readdirSync(join(clone, ".devd")).filter((n) => n.startsWith("config.json.bak-"));
  return { file, run, backups, dir: join(clone, ".devd") };
}

test("a differing worker config is replaced and the old bytes are kept", async () => {
  const w = await world(OLD, VALID);
  expect((await w.run()).ok).toBe(true);
  expect(readFileSync(w.file, "utf8")).toBe(VALID);
  const [b] = w.backups();
  expect(w.backups()).toHaveLength(1);
  expect(readFileSync(join(w.dir, b ?? ""), "utf8")).toBe(OLD);
}, 60_000);

test("a config equal to HQ's is not rewritten and makes no backup", async () => {
  const w = await world(VALID, VALID);
  expect((await w.run()).ok).toBe(true);
  expect(w.backups()).toEqual([]);
}, 60_000);

test("a worker config that cannot be replaced names the machine, the file and the fix", async () => {
  const w = await world(OLD, VALID);
  chmodSync(w.dir, 0o555);
  const res = await w.run();
  chmodSync(w.dir, 0o755);
  expect(res.ok).toBe(false);
  const why = res.ok ? "" : res.error;
  expect(why).toContain("w1");
  expect(why).toContain(w.file);
  expect(why).toContain("copy HQ's .devd/config.json");
  expect(readFileSync(w.file, "utf8")).toBe(OLD);
}, 60_000);

test("an empty worker config is replaced and the empty file is kept too", async () => {
  const w = await world("", VALID);
  expect((await w.run()).ok).toBe(true);
  expect(readFileSync(w.file, "utf8")).toBe(VALID);
  expect(w.backups()).toHaveLength(1);
}, 60_000);

test("two repairs in one second keep two backups with their own bytes", async () => {
  const w = await world(OLD, VALID);
  expect((await w.run()).ok).toBe(true);
  const OLDER = JSON.stringify({ agents: { x: 1 } });
  writeFileSync(w.file, OLDER);
  expect((await w.run()).ok).toBe(true);
  const kept = w.backups().map((n) => readFileSync(join(w.dir, n), "utf8"));
  expect(w.backups().every((n) => n.startsWith("config.json.bak-1700000000."))).toBe(true);
  expect(kept.sort()).toEqual([OLD, OLDER].sort());
}, 60_000);
