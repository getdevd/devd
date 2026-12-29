/**
 * installCleanup runs its install step for real, in a fake home, with a fake `crontab`
 * that keeps the table in a file. The tests prove what the install owns: the script is in
 * place and executable, the old cleanup routes are gone, and one schedule entry is left.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CRONTAB = `#!/bin/sh
table="$FAKE_CRON/table"
if [ "$1" = "-l" ]; then [ -f "$table" ] && cat "$table"; exit 0; fi
cat >"$table"
`;

function rig(initial: string) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const cron = join(root, "cron");
  for (const d of [join(home, "bin"), bin, cron]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "crontab"), CRONTAB);
  chmodSync(join(bin, "crontab"), 0o755);
  writeFileSync(join(cron, "table"), initial);
  writeFileSync(join(home, "bin/docker-prune.sh"), "old\n");
  writeFileSync(join(home, "bin/devd-prune.sh"), "old\n");
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      const [cmd, ...args] = argv;
      const res = await exec({
        cmd: cmd ?? "",
        args,
        purpose: "test: the cleanup install on a fake machine",
        // hygiene-allow real-deadline: the install's own limit passes through; the test never reaches it.
        timeoutMs: opts.timeoutMs ?? 30_000,
        ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        env: childEnv(home, { HOME: home, PATH: withPath(bin), FAKE_CRON: cron }),
      });
      return ok(res);
    },
  };
  return { home, bin, table: () => readFileSync(join(cron, "table"), "utf8"), transport };
}

const DAILY = "17 * * * * $HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1";
const BOOT = "@reboot $HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1";
// A fleet machine runs with the scope that lets the cleanup reach docker, tmp and conversations.
const FLEET = "DEVD_CLEANUP_SCOPE=machine ";
const FLEET_DAILY = DAILY.replace("$HOME", `${FLEET}$HOME`);
const FLEET_BOOT = BOOT.replace("$HOME", `${FLEET}$HOME`);

const OLD_TABLE = [
  "MAILTO=x",
  "17 4 * * * $HOME/bin/docker-prune.sh >> $HOME/docker-prune.log 2>&1",
  "47 4 * * * $HOME/bin/devd-prune.sh --apply >> $HOME/devd-prune.log 2>&1",
  "0 * * * * /usr/bin/other-job",
  "",
].join("\n");

describe("installCleanup", () => {
  test("installs the script, removes both old routes, leaves exactly one entry", async () => {
    const r = rig(OLD_TABLE);
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.installCleanup).toBeDefined();
    expect(await mod?.installCleanup("w1", r.transport, 1, undefined, undefined, true)).toBe(
      "installed",
    );
    const script = join(r.home, ".devd/bin/disk-cleanup.sh");
    expect(readFileSync(script, "utf8")).toBe(
      readFileSync(join(REPO_ROOT, "scripts/disk-cleanup.sh"), "utf8"),
    );
    expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(existsSync(join(r.home, "bin/docker-prune.sh"))).toBe(false);
    expect(existsSync(join(r.home, "bin/devd-prune.sh"))).toBe(false);
    const lines = r
      .table()
      .split("\n")
      .filter((l) => l !== "");
    expect(lines).toEqual(["MAILTO=x", "0 * * * * /usr/bin/other-job", FLEET_DAILY, FLEET_BOOT]);
  });

  test("the installed schedule reconciles disposable fixtures without touching active paths", async () => {
    const r = rig("");
    const { installCleanup } = await import("../../../src/machines/cleanup.ts");
    const { installedDiskBudget } = await import("../../../src/machines/disk.ts");
    expect(
      await installCleanup("w1", r.transport, 1, {
        warning_free_gib: 25,
        critical_free_gib: 10,
        docker_cache_keep_gb: 8,
      }),
    ).toBe("installed");
    expect(installedDiskBudget(join(r.home, ".devd"))).toEqual({
      warningBytes: 25 * 1024 ** 3,
      criticalBytes: 10 * 1024 ** 3,
      cacheKeepGb: 8,
    });
    const scheduled = r
      .table()
      .split("\n")
      .find((line) => line.startsWith("17 "));
    expect(scheduled).toBe(
      `17 * * * * DEVD_CLEANUP_WARNING_BYTES=${25 * 1024 ** 3} DEVD_CLEANUP_FLOOR_BYTES=${10 * 1024 ** 3} DEVD_CLEANUP_CACHE_KEEP_STORAGE=8GB $HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1`,
    );
    const command = scheduled?.split(" ").slice(5).join(" ") ?? "";
    const repo = join(r.home, "queue-repos-secondary/project");
    const stale = join(repo, ".devd/worktrees/stale");
    const active = join(repo, ".devd/worktrees/active");
    const proof = join(r.home, ".devd/tmp/proof/pid-42/disposable");
    const proc = join(r.home, ".devd/fixture-proc");
    const tmp = join(r.home, ".devd/fixture-tmp");
    for (const dir of [repo, proof, join(proc, "41"), tmp]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(r.bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
    writeFileSync(join(r.bin, "devd"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(join(proof, ".devd-temp"), "owner=pid-42\ncreated=1\n");
    const config = join(r.home, ".devd/config.json");
    writeFileSync(config, JSON.stringify({ hq: {}, projects: { fixture: { repo } } }));
    writeFileSync(join(r.home, ".devd/open-cards.txt"), "");
    const unowned = join(repo, ".worktrees/MOX-99");
    const env = childEnv(r.home, {
      HOME: r.home,
      PATH: withPath(r.bin),
      DEVD_CLEANUP_EXTRA_PATH: r.bin,
      DEVD_CLEANUP_PROC: proc,
      DEVD_CLEANUP_TMPROOT: tmp,
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    });
    const invoke = (cmd: string, args: string[]) =>
      // hygiene-allow real-deadline: only a kill limit for child processes; the exit and files decide the result.
      exec({ cmd, args, env, cwd: repo, purpose: "test: scheduled cleanup", timeoutMs: 15_000 });
    const gitSteps = [
      ["init", "-q", "-b", "main"],
      ["commit", "-qm", "fixture", "--allow-empty"],
      ["worktree", "add", "-qb", "devd/MOX-1", stale],
      ["worktree", "add", "-qb", "devd/MOX-2", active],
      ["worktree", "add", "-qb", "manual", unowned],
    ];
    const old = new Date(Date.UTC(2020, 0, 1));
    for (const args of gitSteps) expect((await invoke("git", args)).exitCode).toBe(0);
    writeFileSync(join(repo, ".git/info/exclude"), "local-output\n");
    const ignored = join(unowned, "local-output");
    writeFileSync(ignored, "keep");
    for (const dir of [stale, active, unowned]) utimesSync(dir, old, old);
    symlinkSync(active, join(proc, "41/cwd"));
    for (const _pass of [1, 2]) {
      expect((await invoke("sh", ["-c", command])).exitCode).toBe(0);
      expect(existsSync(stale)).toBe(false);
      expect(readFileSync(ignored, "utf8")).toBe("keep");
      expect(existsSync(proof)).toBe(false);
      expect(existsSync(active)).toBe(true);
    }
    const log = readFileSync(join(r.home, ".devd/disk-cleanup.log"), "utf8");
    expect(log.match(/decision=removed/g)).toHaveLength(1);
    expect(log.match(/MOX-99 reason=ownership_unknown/g)).toHaveLength(2);
    expect(log.match(/observed_delta_bytes=-?\d+/g)).toHaveLength(2);
  });

  test("removes every docker prune line and keeps unrelated lines", async () => {
    const r = rig(
      [
        "*/5 * * * * docker builder prune -af >/dev/null 2>&1",
        "30 3 * * * docker -H tcp://x:2375 --tlsverify image prune -af",
        "30 3 * * * cd /x && /usr/bin/docker container prune -f",
        "# docker image prune -f",
        `20 3 * * * echo "done" && docker image prune -af`,
        `25 3 * * * FOO="a b" docker builder prune -af`,
        `35 3 * * * FOO="a b" echo docker image prune`,
        "50 3 * * * docker -D -H unix:///x image prune -f",
        "55 3 * * * docker -DH unix:///x system prune -af",
        "58 3 * * * docker -clocal image prune -f",
        "40 3 * * * docker run --rm alpine image prune",
        "45 3 * * * docker exec image prune",
        "15 3 * * * PATH=/usr/bin:/bin DOCKER_HOST=unix:///x docker image prune -af",
        `0 7 * * * echo "off; docker image prune"`,
        '0 6 * * * echo "docker image prune is off"',
        "0 * * * * docker image prune -f",
        "1 2 * * * /usr/bin/docker  system prune -af",
        "0 * * * * /usr/bin/other-job",
        "5 5 * * * docker ps",
        "",
      ].join("\n"),
    );
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.installCleanup).toBeDefined();
    expect(await mod?.installCleanup("w1", r.transport, 1, undefined, undefined, true)).toBe(
      "installed",
    );
    const lines = r
      .table()
      .split("\n")
      .filter((l) => l !== "");
    expect(lines).toEqual([
      "# docker image prune -f",
      `35 3 * * * FOO="a b" echo docker image prune`,
      "40 3 * * * docker run --rm alpine image prune",
      "45 3 * * * docker exec image prune",
      `0 7 * * * echo "off; docker image prune"`,
      '0 6 * * * echo "docker image prune is off"',
      "0 * * * * /usr/bin/other-job",
      "5 5 * * * docker ps",
      FLEET_DAILY,
      FLEET_BOOT,
    ]);
  });

  test("a second install leaves one entry; an empty table gets one", async () => {
    const r = rig("");
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.installCleanup).toBeDefined();
    await mod?.installCleanup("w1", r.transport);
    await mod?.installCleanup("w1", r.transport);
    const lines = r.table().split("\n");
    expect(lines.filter((l) => l === DAILY).length).toBe(1);
    expect(lines.filter((l) => l === BOOT).length).toBe(1);
    expect(lines.filter((l) => l.includes("disk-cleanup.sh")).length).toBe(2);
  });
});
