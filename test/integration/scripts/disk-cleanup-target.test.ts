/**
 * scripts/disk-cleanup.sh writes one `category=target` line per run with apply: the used disk,
 * the goal, whether it is over, what each category freed and, when over, the largest entries.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const DAY = 86400;
const MB = 1024 * 1024;
const GIB = 1024 ** 3;
// Setup, one 5 s du call, four cleanup runs of at most 25 s each and the cleanup of the folders.
setDefaultTimeout(120_000);

const at = (daysAgo: number) => new Date((NOW - daysAgo * DAY) * 1000);

function folder(path: string, bytes: number, daysAgo: number): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "data.bin"), Buffer.alloc(bytes, 1));
  utimesSync(join(path, "data.bin"), at(daysAgo), at(daysAgo));
  utimesSync(path, at(daysAgo), at(daysAgo));
}

async function run(cmd: string, args: string[], env: Record<string, string>, timeoutMs = 25_000) {
  return exec({
    cmd,
    args,
    purpose: "test: run the disk cleanup with a stub disk",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
    timeoutMs,
    env: childEnv(env.HOME ?? "", env),
  });
}

test("one target line holds the used disk, the goal, the freed bytes and the largest entries", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  const proc = join(root, "proc");
  for (const d of [home, bin, tmp, proc, join(home, ".devd")]) mkdirSync(d, { recursive: true });
  symlinkSync(`/proc/${process.pid}`, join(proc, String(process.pid)));
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(join(bin, "devd"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  // 100 GiB disk with 40 GiB available.
  writeFileSync(
    join(bin, "df"),
    "#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho 'stub 104857600 62914560 41943040 60% /'\n",
    { mode: 0o755 },
  );
  folder(join(home, "big folder"), 3 * MB, 4);
  folder(join(home, "mid"), 2 * MB, 4);
  folder(join(home, "small"), 1 * MB, 0);
  writeFileSync(join(home, "a.txt"), "a");
  writeFileSync(join(home, "b.txt"), "b");
  const old = join(tmp, "ppcheck_test");
  folder(old, 2 * MB, 2);
  const du = await run("du", ["-sk", old], { HOME: home }, 5_000);
  const removedBytes = Number.parseInt(du.stdout, 10) * 1024;

  const env = (extra: Record<string, string>) => ({
    HOME: home,
    PATH: withPath(bin),
    DEVD_CLEANUP_PROC: proc,
    DEVD_CLEANUP_NOW: String(NOW),
    DEVD_CLEANUP_TMPROOT: tmp,
    DEVD_CLEANUP_FREE_BYTES: String(40 * GIB),
    DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
    DEVD_CLEANUP_DEPLOY: join(root, "none-deploy"),
    DEVD_CLEANUP_COORD: join(root, "none-coord"),
    DEVD_CLEANUP_PMV: join(root, "none-pmv"),
    DEVD_CLEANUP_TMP: join(root, "none-tmp"),
    ...extra,
  });
  const log = join(home, ".devd/disk-cleanup.log");
  const targets = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.includes("category=target "));
  const clean = (args: string[], e: Record<string, string>) => run("bash", [SCRIPT, ...args], e);

  // A run without apply writes no line.
  const dry = await clean([], env({}));
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).not.toContain("category=target");

  // The goal above the used bytes.
  const under = await clean(
    ["--apply"],
    env({ DEVD_CLEANUP_TARGET_USED_BYTES: String(100 * GIB) }),
  );
  expect(under.exitCode).toBe(0);
  let lines = targets();
  expect(lines).toHaveLength(1);
  const first = lines[0] ?? "";
  expect(first).toContain(`used_bytes=${60 * GIB}`);
  expect(first).toContain("over=no");
  expect(first).not.toContain("largest=");
  expect(first).toMatch(new RegExp(`freed=[^ ]*releases:${removedBytes}`));

  // The default goal.
  await clean(["--apply"], env({}));
  lines = targets();
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("target_bytes=53687091200");

  // The goal at 1 byte.
  await clean(["--apply"], env({ DEVD_CLEANUP_TARGET_USED_BYTES: "1" }));
  lines = targets();
  expect(lines).toHaveLength(3);
  const last = lines[2] ?? "";
  expect(last).toContain("over=yes");
  const entries = (last.match(/largest=((?:\\.|\S)+)/)?.[1] ?? "").split(",");
  expect(entries).toHaveLength(5);
  const parsed = entries.map((e) => {
    const [idle, size, ...path] = e.split(":").reverse();
    return { path: path.reverse().join(":"), size: Number(size), idle: Number(idle) };
  });
  const sizes = parsed.map((p) => p.size);
  expect([...sizes].sort((a, b) => b - a)).toEqual(sizes);
  const near = (n: number, mb: number) => Math.abs(n - mb * MB) <= 8192;
  expect(parsed[0]?.path).toBe(join(home, "big\\ folder"));
  expect(near(parsed[0]?.size ?? 0, 3)).toBe(true);
  expect(parsed[0]?.idle).toBe(4);
  expect(near(parsed[1]?.size ?? 0, 2)).toBe(true);
  expect(parsed[1]?.idle).toBe(4);
  expect(near(parsed[2]?.size ?? 0, 1)).toBe(true);
  expect(parsed[2]?.idle).toBe(0);
});
