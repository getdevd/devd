/**
 * On a machine with no /proc (macOS), the cleanup reads processes with ps and lsof, stat with
 * the BSD flags, and the store for landings and managed clones. Fakes stand in for the tools.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, ME, makeRig, makeStore, NOW } from "../../helpers/cleanup-rig.ts";
import { tool } from "../../helpers/env.ts";

const COMMIT = NOW - 5000;
const TOOLS = [
  "bash",
  "sh",
  "git",
  "python3",
  "sed",
  "awk",
  "grep",
  "cat",
  "tr",
  "sort",
  "find",
  "du",
  "df",
  "date",
  "id",
  "mktemp",
  "rm",
  "mkdir",
  "ls",
  "cut",
  "head",
  "tail",
  "wc",
  "xargs",
  "readlink",
  "dirname",
  "basename",
  "sleep",
  "uname",
  "printf",
  "env",
  "kill",
  "true",
  "false",
  "mv",
  "cp",
  "ln",
  "touch",
  "chmod",
  "flock",
  "tee",
  "uniq",
  "expr",
  "comm",
  "od",
];

async function rigNoProc(opts: { blind?: boolean } = {}) {
  const r = await makeRig({ worker: false, open: null });
  rmSync(join(r.home, ".devd/config.json"));
  const paths = {
    t11: await r.squashed("T-11", "T-11", COMMIT),
    t12: await r.squashed("T-12", "T-12", COMMIT),
    t13: await r.squashed("T-13", "T-13", COMMIT),
  };
  makeStore(
    r.home,
    [
      ["T-11", COMMIT + 60],
      ["T-12", COMMIT + 60],
      ["T-13", COMMIT + 60],
    ],
    [{ card: "T-11", cwd: paths.t11, status: "gone" }],
  );
  const fake = join(r.root, "fake");
  const links = join(r.root, "links");
  mkdirSync(fake, { recursive: true });
  mkdirSync(links, { recursive: true });
  for (const name of TOOLS) {
    try {
      symlinkSync(tool(name), join(links, name));
    } catch {
      const found = Bun.which(name);
      if (found !== null) symlinkSync(found, join(links, name));
    }
  }
  const x = (name: string, body: string) =>
    writeFileSync(join(fake, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
  x(
    "ps",
    `case "$*" in
  *E*) echo "  100 /bin/sleep 60 DEVD_WORKTREE=${paths.t13} HOME=/h" ;;
  *) echo "  100 ${ME} S /bin/sleep 60" ;;
esac
`,
  );
  x(
    "lsof",
    opts.blind === true
      ? `printf 'p100\\nftxt\\nn/bin/sleep\\n'\n`
      : `printf 'p100\\nfcwd\\nn${paths.t12}\\nftxt\\nn/bin/sleep\\n'\n`,
  );
  // BSD stat only: -c is an illegal option.
  x(
    "stat",
    `[ "$1" = -c ] && { echo "stat: illegal option -- c" >&2; exit 1; }
case "$2" in %m) exec ${tool("sh")} -c 'exec "$0" -c %Y "$1"' ${Bun.which("stat")} "$3" ;; %u) exec ${Bun.which("stat")} -c %u "$3" ;; esac
exit 1
`,
  );
  x(
    "perl",
    `echo "$*" >>"${r.state}/perl.calls"\nshift; shift\nexec ${tool("perl")} -e 'alarm shift; exec @ARGV' "$@"\n`,
  );
  const env = {
    PATH: `${fake}:${r.bin}:${links}`,
    DEVD_CLEANUP_PROC: join(r.root, "missing-proc"),
  };
  return { r, paths, env };
}

describe("scripts/disk-cleanup.sh with no /proc", () => {
  test("a landed marked worktree goes; one a process uses, by working directory or environment, stays", async () => {
    const { r, paths, env } = await rigNoProc();
    const res = await r.run(env);
    expect(res.out).not.toContain("illegal option");
    expect(existsSync(paths.t11)).toBe(false);
    expect(r.decision(paths.t11)).toContain("reason=card\\ landed");
    expect(existsSync(paths.t12)).toBe(true);
    expect(r.decision(paths.t12)).toContain("reason=in\\ use");
    expect(existsSync(paths.t13)).toBe(true);
    expect(r.decision(paths.t13)).toContain("reason=in\\ use");
  });

  test("a live process whose working directory lsof cannot show keeps every worktree", async () => {
    const { r, paths, env } = await rigNoProc({ blind: true });
    await r.run(env);
    for (const p of Object.values(paths)) expect(existsSync(p)).toBe(true);
  });

  test("a marked clone stays while a live process has no working directory lsof can show", async () => {
    const run = async (blind: boolean) => {
      const { r, env } = await rigNoProc({ blind });
      const clone = join(r.home, "rel-a");
      await git(r.root, ["clone", "-q", r.origin, clone]);
      writeFileSync(join(clone, ".git/devd-origin"), "owner=T-8\n");
      await r.run(env);
      return clone;
    };
    expect(existsSync(await run(true))).toBe(true);
    expect(existsSync(await run(false))).toBe(false);
  });

  test("when ps cannot read environments nothing is proven unused", async () => {
    const { r, paths, env } = await rigNoProc();
    const fake = env.PATH.split(":")[0] ?? "";
    writeFileSync(
      join(fake, "ps"),
      `#!/bin/sh\ncase "$*" in *E*) exit 1 ;; *) echo "  100 ${ME} S /bin/sleep 60" ;; esac\n`,
      { mode: 0o755 },
    );
    await r.run(env);
    for (const p of Object.values(paths)) expect(existsSync(p)).toBe(true);
  });

  test("timeouts use perl when there is no timeout command", async () => {
    const { r, env } = await rigNoProc();
    writeFileSync(
      join(r.bin, "docker"),
      `#!/bin/sh\ncase "$1 $2" in "info "*) exit 0 ;; "buildx ls") exit 0 ;; "ps -q") exit 0 ;; esac\nexit 0\n`,
      { mode: 0o755 },
    );
    await r.run(env);
    const perl = existsSync(join(r.state, "perl.calls"))
      ? readFileSync(join(r.state, "perl.calls"), "utf8")
      : "";
    expect(perl).toContain("docker buildx ls");
  });
});
