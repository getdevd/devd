/**
 * scripts/disk-cleanup.sh with a stubbed `docker` and a fake process table. The stub keeps
 * its state in files: the unused volumes (with creation time and label), the images and the
 * build cache (with age and whether a running container uses them), and the text each prune
 * prints. The tests prove what the script owns: which docker calls it makes, which volumes
 * it removes, what it logs, and which worktrees it leaves alone.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const HOUR = 3600;
const iso = (epoch: number) => new Date(epoch * 1000).toISOString();
const ago = (days: number) => iso(NOW - days * 24 * HOUR);
const ANON = "a".repeat(64);
const ANON_USED_BY_NOBODY = "b".repeat(64);

const DOCKER_STUB = `#!/bin/bash
S="$DOCKER_STUB"
echo "$*" >>"$S/calls"
case "$1" in
  info) exit 0 ;;
  system) cat "$S/df" ;;
  container) cat "$S/out.container" ;;
  builder)
    # builder prune -af --keep-storage SIZE: the call is recorded; the stub frees nothing itself
    cat "$S/out.builder" ;;
  buildx)
    case "$2" in
      ls) [ -f "$S/builders" ] && cat "$S/builders" ;;
      du) cat "$S/buildx-$4" ;;
      *) exit 1 ;;
    esac ;;
  image)
    if [ "$2 $3" = "prune -af" ]; then
      n="\${5#until=}"; n="\${n%h}"
      while read -r id age used; do
        if [ "$used" = 0 ] && [ "$age" -ge "$n" ]; then echo "$id" >>"$S/removed_images"; else echo "$id $age $used" >>"$S/images.new"; fi
      done <"$S/images"
      mv "$S/images.new" "$S/images" 2>/dev/null || : >"$S/images"
      cat "$S/out.image.unused"
    else
      cat "$S/out.image.dangling"
    fi ;;
  ps) cat "$S/running" ;;
  inspect) [ ! -e "$S/inspect-failed" ] || exit 1; cat "$S/mounts" ;;
  volume)
    case "$2" in
      ls)
        case "$*" in
          *dangling=true*) cat "$S/unused_volumes" ;;
          *) cat "$S/unused_volumes" "$S/used_volumes" ;;
        esac ;;
      inspect) cat "$S/vol/\${@: -1}" ;;
      rm)
        if grep -qxF "$3" "$S/used_volumes"; then echo "volume $3 is in use" >&2; exit 1; fi
        echo "$3" >>"$S/removed_volumes" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`;

type Volume = {
  name: string;
  created: string;
  label?: string;
  size?: string;
  /** Docker marked it as the volume of an anonymous mount. */
  anonymous?: boolean;
};

type Rig = {
  home: string;
  bin: string;
  state: string;
  proc: string;
  log: string;
  run: (apply?: boolean) => Promise<{ code: number; out: string }>;
  calls: () => string[];
  removed: (what: string) => string[];
};

function rig(
  opts: { volumes?: Volume[]; used?: Volume[]; images?: string; cache?: string } = {},
): Rig {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "docker");
  const proc = join(root, "proc");
  for (const d of [home, bin, join(state, "vol"), proc]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), DOCKER_STUB);
  chmodSync(join(bin, "docker"), 0o755);
  const volumes = opts.volumes ?? [];
  writeFileSync(join(state, "unused_volumes"), volumes.map((v) => `${v.name}\n`).join(""));
  const used = opts.used ?? [];
  writeFileSync(join(state, "used_volumes"), used.map((v) => `${v.name}\n`).join(""));
  for (const v of [...volumes, ...used])
    writeFileSync(
      join(state, "vol", v.name),
      `${v.created}|${v.label ?? ""}|${v.anonymous === true ? "anonymous" : ""}\n`,
    );
  const rows = [...volumes, ...used].map((v) => `${v.name}   0   ${v.size ?? "0B"}`);
  writeFileSync(
    join(state, "df"),
    [
      "Images space usage:",
      "",
      "VOLUME NAME   LINKS   SIZE",
      ...rows,
      "",
      "Build cache usage: 0B",
      "",
    ].join("\n"),
  );
  writeFileSync(join(state, "running"), "");
  writeFileSync(join(state, "mounts"), "");
  writeFileSync(join(state, "images"), opts.images ?? "");
  writeFileSync(join(state, "cache"), opts.cache ?? "");
  for (const f of ["out.container", "out.builder", "out.image.dangling", "out.image.unused"])
    writeFileSync(join(state, f), "");
  const log = join(home, ".devd/disk-cleanup.log");
  const lines = (file: string) =>
    existsSync(join(state, file))
      ? readFileSync(join(state, file), "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];
  return {
    home,
    bin,
    state,
    proc,
    log,
    calls: () => lines("calls"),
    removed: (what) => lines(`removed_${what}`),
    run: async (apply = true) => {
      const res = await exec({
        cmd: "bash",
        args: [SCRIPT, ...(apply ? ["--apply"] : [])],
        purpose: "test: run the disk cleanup",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 10_000,
        env: childEnv(home, {
          HOME: home,
          PATH: withPath(bin),
          DOCKER_STUB: state,
          DEVD_CLEANUP_NOW: String(NOW),
          DEVD_CLEANUP_PROC: proc,
          // Plenty of free space: the host disk must not decide which prune runs.
          DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
        }),
      });
      return { code: res.exitCode ?? -1, out: `${res.stdout}\n${res.stderr}` };
    },
  };
}

describe("scripts/disk-cleanup.sh volumes", () => {
  test("a future keep-until is kept; a past one and an anonymous volume are removed; no prune -a", async () => {
    const r = rig({
      volumes: [
        { name: "proof_db", created: ago(30), label: iso(NOW + 2 * 24 * HOUR) },
        { name: "old_db", created: ago(30), label: iso(NOW - 2 * 24 * HOUR) },
        { name: ANON, created: ago(0.1), anonymous: true },
      ],
    });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(r.removed("volumes").sort()).toEqual(["old_db", ANON].sort());
    expect(r.calls().some((c) => /^volume prune/.test(c))).toBe(false);
    expect(r.calls().some((c) => / -a\b| --all\b|-af/.test(c) && c.startsWith("volume"))).toBe(
      false,
    );
  });

  test("a named volume with a 64-character hex name is kept until its keep-until time", async () => {
    const r = rig({
      volumes: [
        { name: "c".repeat(64), created: ago(1) },
        { name: "d".repeat(64), created: ago(4) },
      ],
    });
    await r.run();
    expect(r.removed("volumes")).toEqual(["d".repeat(64)]);
  });

  test("a volume that a container uses is never removed, however old", async () => {
    const r = rig({
      used: [
        { name: "in_use_old", created: ago(40), label: "2020-01-01" },
        { name: "e".repeat(64), created: ago(40), anonymous: true },
      ],
      volumes: [{ name: "idle_old", created: ago(40) }],
    });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(r.removed("volumes")).toEqual(["idle_old"]);
    expect(r.calls().filter((c) => c.startsWith("volume rm"))).toEqual(["volume rm idle_old"]);
    expect(r.calls().filter((c) => c.startsWith("volume ls"))).toEqual([
      "volume ls -q --filter dangling=true",
    ]);
  });

  test("a date-only label is kept through the end of that UTC day", async () => {
    const r = rig({
      volumes: [
        { name: "today", created: ago(30), label: "2026-11-20" },
        { name: "yesterday", created: ago(30), label: "2026-11-19" },
      ],
    });
    await r.run();
    expect(r.removed("volumes")).toEqual(["yesterday"]);
  });

  test("an unlabeled named volume: 1 day old is kept, 4 days old is removed", async () => {
    const r = rig({
      volumes: [
        { name: "young", created: ago(1) },
        { name: "old", created: ago(4) },
      ],
    });
    await r.run();
    expect(r.removed("volumes")).toEqual(["old"]);
  });

  test("a volume whose time cannot be read is kept", async () => {
    const r = rig({
      volumes: [
        { name: "odd_label", created: ago(30), label: "someday" },
        { name: "odd_created", created: "not a time" },
      ],
    });
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(res.out).toContain("category=volumes freed_bytes=0");
    expect(r.removed("volumes")).toEqual([]);
  });

  test("without --apply nothing is removed or logged", async () => {
    const r = rig({ volumes: [{ name: "old", created: ago(9) }], images: "img 100 0\n" });
    const res = await r.run(false);
    expect(res.code).toBe(0);
    expect(r.removed("volumes")).toEqual([]);
    expect(r.calls().some((c) => c.includes("prune"))).toBe(false);
    expect(existsSync(r.log)).toBe(false);
  });
});

describe("scripts/disk-cleanup.sh images, containers and cache", () => {
  test("a used image and used cache are kept; unused ones 24 hours or older are removed; cache is pruned by size", async () => {
    const r = rig({
      images: "used_old 200 1\nunused_old 100 0\nunused_day 30 0\nunused_young 23 0\n",
      cache: "used_cache 200 1\nold_cache 100 0\nday_cache 30 0\nyoung_cache 23 0\n",
    });
    await r.run();
    expect(r.removed("images")).toEqual(["unused_old", "unused_day"]);
    expect(r.calls()).toContain("image prune -af --filter until=24h");
    expect(r.calls()).toContain("builder prune -af --keep-storage 5GB");
    expect(
      r
        .calls()
        .filter((c) => c.startsWith("builder prune"))
        .join("\n"),
    ).not.toContain("until=");
    expect(r.calls().some((c) => c.includes("volume prune"))).toBe(false);
    expect(r.calls()).toContain("container prune -f");
  });
});

describe("scripts/disk-cleanup.sh log", () => {
  test("each category logs the bytes the docker output reports", async () => {
    const r = rig({
      volumes: [
        { name: "gone", created: ago(9), size: "4kB" },
        { name: ANON_USED_BY_NOBODY, created: ago(0.5), size: "1.2MB", anonymous: true },
        { name: "kept", created: ago(0.5), size: "9GB" },
      ],
    });
    const out = (f: string, text: string) => writeFileSync(join(r.state, f), text);
    out("out.container", "Deleted Containers:\nabc\n\nTotal reclaimed space: 2MB\n");
    out("out.image.dangling", "Total reclaimed space: 1GB\n");
    out("out.image.unused", "Total reclaimed space: 500MB\n");
    out("out.builder", "Total reclaimed space: 3.5GB\n");
    const res = await r.run();
    expect(res.code).toBe(0);
    const lines = readFileSync(r.log, "utf8").trim().split("\n");
    const bytes = (cat: string) => {
      const line = lines.find((l) => l.includes(`category=${cat} `));
      return /freed_bytes=(\d+)/.exec(line ?? "")?.[1];
    };
    expect(bytes("containers")).toBe("2000000");
    expect(bytes("images")).toBe("1500000000");
    expect(bytes("build-cache")).toBe("3500000000");
    expect(bytes("volumes")).toBe("1204000");
    expect(bytes("worktrees")).toBe("0");
    expect(bytes("sockets")).toBe("0");
    expect(bytes("transcripts")).toBe("0");
    expect(lines).toHaveLength(11);
    expect(lines.at(-2)).toContain("category=filesystem freed_bytes=0");
    expect(lines.at(-2)).toContain("pressure=normal observed_delta_bytes=0");
    expect(lines[0]).toStartWith("2026-11-20T12:00:00Z category=containers");
  });
});

test("reports cache estimates per local running builder without adding them to freed bytes", async () => {
  const r = rig();
  const builder = (name: string, driver: string, endpoint: string) => ({
    Name: name,
    Driver: driver,
    Nodes: [{ Name: `${name}0`, Endpoint: endpoint, Status: "running" }],
  });
  const rows = [
    builder("default", "docker", "default"),
    builder("dedicated", "docker-container", "unix:///var/run/docker.sock"),
    builder("remote", "docker-container", "tcp://remote.invalid:2376"),
  ];
  writeFileSync(join(r.state, "builders"), rows.map((row) => JSON.stringify(row)).join("\n"));
  writeFileSync(join(r.state, "buildx-default"), "Reclaimable: 1GB\nTotal: 4GB\n");
  writeFileSync(join(r.state, "buildx-dedicated"), "Reclaimable: 3GB\nTotal: 9GB\n");
  writeFileSync(join(r.bin, "timeout"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
  expect((await r.run()).code).toBe(0);
  const report = readFileSync(r.log, "utf8");
  expect(report).toContain(
    "category=builder-cache-inventory freed_bytes=0 builder=default total_estimate=4GB reclaimable_estimate=1GB",
  );
  expect(report).toContain(
    "category=builder-cache-inventory freed_bytes=0 builder=dedicated total_estimate=9GB reclaimable_estimate=3GB",
  );
  expect(r.calls()).not.toContain("buildx du --builder remote");
});

describe("scripts/disk-cleanup.sh worktrees", () => {
  const git = (cwd: string, ...args: string[]) =>
    exec({
      cmd: tool("git"),
      args: ["-C", cwd, ...args],
      purpose: "test: build a worktree fixture",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 5_000,
      env: childEnv(cwd, {
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      }),
    });

  async function fixture() {
    const r = rig();
    const repo = join(r.home, "proj");
    const devd = join(r.home, ".devd");
    mkdirSync(devd, { recursive: true });
    writeFileSync(
      join(devd, "config.json"),
      JSON.stringify({ hq: {}, projects: { fixture: { repo } } }),
    );
    const open = join(devd, "open-cards.txt");
    writeFileSync(open, "");
    utimesSync(open, NOW, NOW);
    mkdirSync(repo);
    await git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "init");
    const base = join(repo, ".devd/worktrees");
    let next = 1;
    const make = async (name: string) => {
      const path = join(base, name);
      await git(
        repo,
        "worktree",
        "add",
        "-q",
        "-b",
        name === "fresh" ? name : `devd/MOX-${next++}`,
        path,
      );
      const old = new Date((NOW - 10 * 24 * HOUR) * 1000);
      utimesSync(path, old, old);
      return path;
    };
    mkdirSync(base, { recursive: true });
    const paths = {
      stale: await make("stale"),
      dirty: await make("dirty"),
      cwdLive: await make("cwd-live"),
      envLive: await make("env-live"),
      fdLive: await make("fd-live"),
      exeLive: await make("exe-live"),
      fresh: await make("fresh"),
    };
    writeFileSync(join(paths.dirty, "work.txt"), "unsaved\n");
    utimesSync(
      paths.dirty,
      new Date((NOW - 10 * 24 * HOUR) * 1000),
      new Date((NOW - 10 * 24 * HOUR) * 1000),
    );
    const fresh = new Date(NOW * 1000);
    utimesSync(paths.fresh, fresh, fresh);
    // A process whose directory is inside one worktree, and one started for another.
    mkdirSync(join(r.proc, "101"));
    symlinkSync(join(paths.cwdLive, "."), join(r.proc, "101/cwd"));
    mkdirSync(join(r.proc, "102"));
    symlinkSync("/", join(r.proc, "102/cwd"));
    writeFileSync(join(r.proc, "102/environ"), `A=b\0DEVD_WORKTREE=${paths.envLive}\0`);
    // A process in another directory that holds a file of one worktree open, and one that
    // runs a program from another.
    mkdirSync(join(r.proc, "103/fd"), { recursive: true });
    symlinkSync("/", join(r.proc, "103/cwd"));
    symlinkSync(join(paths.fdLive, "a.txt"), join(r.proc, "103/fd/5"));
    mkdirSync(join(r.proc, "104"));
    symlinkSync("/", join(r.proc, "104/cwd"));
    symlinkSync(join(paths.exeLive, "tool"), join(r.proc, "104/exe"));
    return { r, repo, paths };
  }

  test("a clean closed worktree goes while live, dirty, unowned and primary checkouts stay", async () => {
    const { r, repo, paths } = await fixture();
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(false);
    for (const kept of [
      paths.dirty,
      paths.cwdLive,
      paths.envLive,
      paths.fdLive,
      paths.exeLive,
      paths.fresh,
      repo,
    ])
      expect(existsSync(kept)).toBe(true);
    expect(res.out).toContain("keep worktree");
    const report = readFileSync(r.log, "utf8");
    expect(report).toMatch(
      /category=worktree-candidate freed_bytes=0 decision=hold size_bytes=\d+ owner=MOX-2 .*reason=dirty/,
    );
    expect(report).toMatch(
      /category=worktree-candidate freed_bytes=0 decision=removed size_bytes=\d+ owner=MOX-1/,
    );
  });

  test("a zombie with no readable directory does not block the cleanup", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "105"));
    writeFileSync(join(r.proc, "105/status"), "Name:\tx\nState:\tZ (zombie)\n");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(false);
  });

  test("a live process of ours with no readable directory keeps every worktree", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "106"));
    writeFileSync(join(r.proc, "106/cmdline"), "/usr/sbin/daemon\0");
    writeFileSync(join(r.proc, "106/status"), "Name:\tx\nState:\tS (sleeping)\n");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(res.out).toContain("category=worktrees freed_bytes=0");
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("a kernel thread, flagged by the kernel, does not block the cleanup", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "109"));
    writeFileSync(join(r.proc, "109/stat"), "109 (kworker/0:1) I 2 0 0 0 -1 69238880 0 0 0 0 0\n");
    writeFileSync(join(r.proc, "109/status"), "Name:\tkworker\nState:\tI (idle)\n");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(false);
  });

  test("a user process with a cleared command line still keeps the worktrees", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "110"));
    writeFileSync(join(r.proc, "110/cmdline"), "");
    writeFileSync(join(r.proc, "110/stat"), "110 (daemon) S 1 0 0 0 -1 4194560 0 0 0 0 0\n");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("a process whose state cannot be read counts as alive", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "107"));
    writeFileSync(join(r.proc, "107/cmdline"), "/usr/sbin/daemon\0");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("a worktree that a running container mounts is kept", async () => {
    const { r, paths } = await fixture();
    writeFileSync(join(r.state, "running"), "abc123\n");
    writeFileSync(join(r.state, "mounts"), `${paths.stale}/src\n/var/lib/other\n`);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("keeps worktrees and records the hold when Docker mount inspection fails", async () => {
    const { r, paths } = await fixture();
    writeFileSync(join(r.state, "running"), "abc123\n");
    writeFileSync(join(r.state, "inspect-failed"), "");
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(true);
    expect(res.out).toContain(
      "category=worktrees freed_bytes=0 skipped=container-mounts-unavailable",
    );
    expect(res.out).toContain(
      "category=releases freed_bytes=0 skipped=container-mounts-unavailable",
    );
  });

  test("a process started with a path of the worktree keeps it, whatever its directory", async () => {
    const { r, paths } = await fixture();
    mkdirSync(join(r.proc, "108"));
    symlinkSync("/", join(r.proc, "108/cwd"));
    writeFileSync(join(r.proc, "108/cmdline"), `/usr/bin/tool\0${paths.stale}/src\0`);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("nothing is removed when the process table is missing", async () => {
    const { r, paths } = await fixture();
    const empty = join(r.home, "no-proc");
    mkdirSync(empty);
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, "--apply"],
      purpose: "test: run the disk cleanup without a process table",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      env: childEnv(r.home, {
        HOME: r.home,
        PATH: withPath(r.bin),
        DOCKER_STUB: r.state,
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_PROC: empty,
      }),
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("category=worktrees freed_bytes=0");
    expect(existsSync(paths.stale)).toBe(true);
  });

  test("a clone under the worktree directory is not removed", async () => {
    const { r } = await fixture();
    const clone = join(r.home, ".devd/worktrees/clone");
    mkdirSync(join(clone, ".git"), { recursive: true });
    const old = new Date((NOW - 10 * 24 * HOUR) * 1000);
    utimesSync(clone, old, old);
    const res = await r.run();
    expect(res.out).toContain("category=worktrees");
    expect(existsSync(clone)).toBe(true);
  });
});
