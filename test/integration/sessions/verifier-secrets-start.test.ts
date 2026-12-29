import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SecretReader } from "../../../src/core/verifier-secrets.ts";
import { varsLoader } from "../../../src/sessions/linux-launch.ts";
import type { SessionError, SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { describeSpawnError, spawnSession } from "../../../src/sessions/spawn.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("X-9");
const VALUE = "hunter2-very-secret-value";

class SpecRunner extends StubRunner {
  specs: SessionSpec[] = [];
  override async start(spec?: SessionSpec) {
    if (spec !== undefined) this.specs.push(spec);
    return err<SessionError>({ kind: "start-failed", detail: "stub: stop after the spec is seen" });
  }
}

async function rig(secrets: Record<string, string> | undefined) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  await gitIn(repo, "init", "-q");
  await gitIn(repo, "commit", "-q", "--allow-empty", "-m", "first");
  const revision = await gitIn(repo, "rev-parse", "HEAD");
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", {
    card: CARD,
    connection: "p",
    seq: 1,
    commit: revision,
    repo,
    project: "p",
    repos: [],
  });
  const projects = {
    p: { repo, ...(secrets === undefined ? {} : { verifier_secrets: secrets }) },
  };
  const runner = new SpecRunner();
  const logger = new MemoryLogger(clock);
  const deps = (secretReader: SecretReader) => ({
    store,
    runner,
    clock,
    logger,
    lockDir: tempDir(),
    rolesDir: tempDir(),
    projects,
    secretReader,
  });
  const target: SessionTarget = { role: "engineer", card: CARD, verifier: true };
  const request = {
    target,
    prompt: "verify",
    cwd: repo,
    env: {},
    repo,
    project: "p",
    landingSeq: 1,
  };
  return { store, runner, logger, deps, request };
}

test("a failed secret read refuses the verifier start, names the variable and starts nothing", async () => {
  const { store, runner, deps, request } = await rig({ SHOP_PW: "staging-SHOP_PW" });
  const reader: SecretReader = async () => err("Secret Manager answered HTTP 403");
  const res = await spawnSession(request, deps(reader));
  expect(res.ok).toBe(false);
  if (res.ok) return;
  expect(res.error.kind).toBe("secret");
  const text = describeSpawnError(res.error);
  expect(text).toContain("SHOP_PW");
  expect(text).toContain("Secret Manager read");
  expect(runner.specs).toHaveLength(0);
  expect(store.liveSessions()).toHaveLength(0);
});

test("a project with the map gets the value in the runner spec only; one without gets none", async () => {
  const withMap = await rig({ SHOP_PW: "staging-SHOP_PW" });
  const asked: string[] = [];
  const reader: SecretReader = async (id) => {
    asked.push(id);
    return ok(VALUE);
  };
  const first = await spawnSession(withMap.request, withMap.deps(reader));
  expect(first.ok || first.error.kind === "session").toBe(true);
  expect(asked).toEqual(["staging-SHOP_PW"]);
  const spec = withMap.runner.specs[0];
  expect(spec?.secretEnv).toEqual({ SHOP_PW: VALUE });
  expect(JSON.stringify(spec?.env)).not.toContain(VALUE);
  const stored = JSON.stringify([
    withMap.store.eventsOfKind("card.landed"),
    withMap.store.liveSessions(),
    withMap.logger.lines,
  ]);
  expect(stored).not.toContain(VALUE);

  const without = await rig(undefined);
  await spawnSession(without.request, without.deps(reader));
  expect(without.runner.specs[0]).toBeDefined();
  expect(without.runner.specs[0]?.secretEnv).toBeUndefined();
  expect(asked).toEqual(["staging-SHOP_PW"]);
});

test("the loader sets the variable for the command and removes the file", async () => {
  const dir = tempDir();
  const file = join(dir, "vars");
  writeFileSync(file, `SHOP_PW ${Buffer.from(VALUE).toString("base64")}\n`);
  const [cmd = "sh", ...rest] = varsLoader(file);
  const run = await exec({
    cmd,
    args: [...rest, "sh", "-c", 'printf "%s|%s" "$' + '{#SHOP_PW}" "$SHOP_PW"'],
    purpose: "test: vars loader",
    // hygiene-allow real-deadline: a hang guard on a local sh that ends at once.
    timeoutMs: 10_000,
    env: childEnv(dir),
  });
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toBe(`${VALUE.length}|${VALUE}`);
  expect(() => readFileSync(file)).toThrow();
});

test("the loader keeps edge whitespace and trailing newlines of a value", async () => {
  const value = "  pw with space\n\n";
  const dir = tempDir();
  const file = join(dir, "vars");
  writeFileSync(file, `SHOP_PW ${Buffer.from(value).toString("base64")}\n`);
  const [cmd = "sh", ...rest] = varsLoader(file);
  const out = await exec({
    cmd,
    args: [...rest, "sh", "-c", 'printf %s "$SHOP_PW" | base64'],
    purpose: "test: vars loader whitespace",
    // hygiene-allow real-deadline: a hang guard on a local sh that ends at once.
    timeoutMs: 10_000,
    env: childEnv(dir),
  });
  expect(out.exitCode).toBe(0);
  expect(out.stdout.trim()).toBe(Buffer.from(value).toString("base64"));
});
