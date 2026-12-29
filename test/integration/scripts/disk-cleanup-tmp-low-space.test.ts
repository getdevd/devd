/** Under the warning line, unused system tmp output goes after 6 hours; claude-<uid> keeps 24. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const GIB = 1024 ** 3;
setDefaultTimeout(30_000);

function rig() {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const coord = join(root, "coordination");
  const tmproot = join(root, "tmproot");
  const proc = join(root, "proc");
  for (const d of [home, bin, coord, tmproot, proc]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\n[ "$*" = "card list --json --project p1" ] || exit 2\necho '[{"id":"AGX-77"}]'\n`,
    { mode: 0o755 },
  );
  const uid = process.getuid?.();
  const process_ = (pid: number, cwd: string) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    symlinkSync(cwd, join(proc, `${pid}/cwd`));
    writeFileSync(
      join(proc, `${pid}/status`),
      `Name:\tp\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${uid}\t0\t0\t0\n`,
    );
  };
  process_(1111, home);
  const entry = (dir: string, name: string, hours: number) => {
    const p = join(dir, name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "f.txt"), "x".repeat(2000));
    const t = new Date((NOW - hours * 3600) * 1000);
    utimesSync(join(p, "f.txt"), t, t);
    utimesSync(p, t, t);
    return p;
  };
  entry(tmproot, "old", 7);
  entry(tmproot, "young", 5);
  process_(2222, entry(tmproot, "used", 7));
  const linked = entry(tmproot, "linked", 7);
  symlinkSync(home, join(linked, "l"));
  // Age the link itself and its folder again: the link's creation made both current.
  const old7 = new Date((NOW - 7 * 3600) * 1000);
  lutimesSync(join(linked, "l"), old7, old7);
  utimesSync(linked, old7, old7);
  entry(tmproot, "run-AGX-77-x", 7);
  entry(join(tmproot, `claude-${uid}`, "s"), "scratch", 7);
  mkdirSync(join(coord, "rel1/.git"), { recursive: true });
  const t = new Date((NOW - 7 * 3600) * 1000);
  utimesSync(join(coord, "rel1"), t, t);
  utimesSync(join(coord, "rel1/.git"), t, t);
  const run = async (free: string) => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, "--apply"],
      purpose: "test: run the disk cleanup on the system tmp folder",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 20_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_CONFIG: join(REPO_ROOT, "test/fixtures/disk-cleanup-config.json"),
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_FREE_BYTES: free,
        DEVD_CLEANUP_WARNING_BYTES: String(30 * GIB),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_COORD: coord,
        DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
        DEVD_CLEANUP_PMV: join(root, "pmv"),
        DEVD_CLEANUP_TMP: join(root, "tmp"),
        DEVD_CLEANUP_TMPROOT: tmproot,
      }),
    });
    return res.exitCode ?? -1;
  };
  const at = (...p: string[]) => existsSync(join(tmproot, ...p));
  return { run, at, coord, uid, home };
}

describe("scripts/disk-cleanup.sh tmp age under the warning line", () => {
  test("under the line the 7 hour entry goes and the guarded ones stay", async () => {
    const r = rig();
    expect(await r.run(String(20 * GIB))).toBe(0);
    expect(r.at("old")).toBe(false);
    expect(r.at("young")).toBe(true);
    expect(r.at("used")).toBe(true);
    // The link goes; the folder it points to stays.
    expect(r.at("linked")).toBe(false);
    expect(existsSync(r.home)).toBe(true);
    expect(r.at("run-AGX-77-x")).toBe(true);
    expect(r.at(`claude-${r.uid}`, "s", "scratch")).toBe(true);
    expect(existsSync(join(r.coord, "rel1"))).toBe(true);
  });

  const cases: { label: string; free: string }[] = [
    { label: "over the line", free: String(100 * GIB) },
    { label: "unreadable", free: "unknown" },
  ];
  for (const { label, free } of cases) {
    test(`with free space ${label} the 7 hour entry stays`, async () => {
      const r = rig();
      expect(await r.run(free)).toBe(0);
      expect(r.at("old")).toBe(true);
    });
  }
});
