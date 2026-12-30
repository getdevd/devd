/** `fetched` reads the commit of its own fetch, never one that another call fetched into the clone. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { fetched } from "../../../src/cli/spec-origin-check.ts";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { boundedGitIn, boundedGitRunner } from "../../helpers/bounded-git.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const git = boundedGitIn;

type Deps = Pick<CliDeps, "cwd" | "env" | "clock" | "git" | "out">;
type Got = Awaited<ReturnType<typeof fetched>>;

let root = "";
let origin = "";
let clone = "";
let pusher = "";
let n = 0;

async function push(): Promise<string> {
  n += 1;
  writeFileSync(join(pusher, "f.txt"), `${n}\n`);
  await git(pusher, "commit", "-qam", `c${n}`);
  await git(pusher, "push", "-q", "origin", "HEAD:main");
  return git(pusher, "rev-parse", "HEAD");
}

function shaOf(r: Got | undefined): string {
  if (typeof r !== "object") throw new Error(`no snapshot: ${r}`);
  return r.sha;
}

const depsOf = (g: CliDeps["git"]): Deps => ({
  cwd: clone,
  env: { HOME: root },
  clock: new FakeClock(1),
  out: () => {},
  git: g,
});
const config = Config.parse({});
const real: CliDeps["git"] = () => boundedGitRunner;
const call = (g: CliDeps["git"], clock: Clock = new FakeClock(1)) =>
  fetched({ ...depsOf(g), clock }, config, root, "k", clone);
const refs = () => git(clone, "for-each-ref", "refs/devd");

async function setup(): Promise<void> {
  root = tempDir("origin-own-");
  origin = join(root, "origin.git");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  pusher = join(root, "pusher");
  await git(root, "clone", "-q", origin, pusher);
  writeFileSync(join(pusher, "f.txt"), "0\n");
  await git(pusher, "add", ".");
  await git(pusher, "commit", "-qm", "c0");
  await git(pusher, "push", "-q", "origin", "HEAD:main");
  clone = join(root, "clone");
  await git(root, "clone", "-q", origin, clone);
}

test("a second call that fetches B after the fetch of call 1 leaves call 1 on A", async () => {
  await setup();
  const a = await push();
  let b = "";
  let inner: Got | undefined;
  let fired = false;
  const wrapped: CliDeps["git"] = () => async (req) => {
    const r = await boundedGitRunner(req);
    if (!fired && req.args[0] === "fetch") {
      fired = true;
      b = await push();
      inner = await call(real);
    }
    return r;
  };
  const first = await call(wrapped);
  expect(shaOf(first)).toBe(a);
  expect(shaOf(inner)).toBe(b);
  expect(await refs()).toBe("");
});

test("a fetch that is still writing when call 1 reads never gives call 1 a refusal", async () => {
  await setup();
  await push();
  let fired = false;
  const wrapped: CliDeps["git"] = () => async (req) => {
    const r = await boundedGitRunner(req);
    if (!fired && req.args[0] === "fetch") {
      fired = true;
      // Another fetch is mid-write: FETCH_HEAD is empty.
      writeFileSync(join(clone, ".git", "FETCH_HEAD"), "");
      await push();
      await call(real);
      writeFileSync(join(clone, ".git", "FETCH_HEAD"), "");
    }
    return r;
  };
  const first = await call(wrapped);
  expect(typeof first).toBe("object");
  expect(await refs()).toBe("");
});

test("stress: 4 loops of 60 calls on one clone never refuse and never read an older commit", async () => {
  await setup();
  let stop = false;
  const pushing = (async () => {
    while (!stop) await push();
  })();
  const bad: string[] = [];
  const loop = async () => {
    for (let i = 0; i < 60; i++) {
      const before = await git(origin, "rev-parse", "HEAD");
      const r = await call(real, realClock);
      if (typeof r === "string") bad.push(r);
      else {
        try {
          await git(clone, "merge-base", "--is-ancestor", before, r.sha);
        } catch {
          bad.push(`older: ${r.sha} before ${before}`);
        }
      }
    }
  };
  try {
    const done = await Promise.allSettled([loop(), loop(), loop(), loop()]);
    for (const d of done) if (d.status === "rejected") bad.push(`loop failed: ${d.reason}`);
  } finally {
    stop = true;
    const last = await Promise.allSettled([pushing]);
    for (const d of last) if (d.status === "rejected") bad.push(`pusher failed: ${d.reason}`);
  }
  expect(bad).toEqual([]);
  expect(await refs()).toBe("");
}, 120_000);
