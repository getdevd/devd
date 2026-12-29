import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stopStacksScript } from "../../../src/sessions/worktrees.ts";
import { exec, linkInto } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * A fake docker that lists one container per compose directory. When `mark` is set, `docker ps`
 * also writes fake `/proc` entries for its parent (the script) and that one's parent, with cwd
 * `mark`, so the test needs no pid in advance.
 */
function setup(dirs: string[], mark?: string) {
  const root = tempDir("devd-busy-");
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  const log = join(root, "calls");
  mkdirSync(bin);
  mkdirSync(proc);
  writeFileSync(log, "");
  const markCmd =
    mark === undefined
      ? ""
      : [
          `pp=$(while read -r k v; do [ "$k" = PPid: ] && echo "$v"; done < /proc/$PPID/status)`,
          `for n in $PPID $pp; do mkdir -p "${proc}/$n"; ln -s "${mark}" "${proc}/$n/cwd"; done`,
          `mkdir -p "${proc}/$PPID"; printf 'PPid:\\t'"$pp"'\\n' > "${proc}/$PPID/status"`,
        ].join("\n");
  const body = [
    "#!/bin/sh",
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    "  ps)",
    markCmd,
    `    printf '${dirs.map((_, i) => `c${i}`).join("\\n")}\\n' ;;`,
    "  inspect)",
    "    for last; do :; done",
    '    case "$last" in',
    ...dirs.map((d, i) => `      c${i}) echo "${d}" ;;`),
    "    esac ;;",
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(bin, "docker"), body, { mode: 0o755 });
  const tools = join(root, "tools");
  for (const name of ["sh", "timeout", "readlink", "mkdir", "ln"])
    linkInto(tools, name, Bun.which(name, { PATH: "/usr/bin:/bin" }) ?? `/usr/bin/${name}`);
  const stops = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((c) => c.startsWith("stop "));
  /** Adds a fake process whose cwd is `target`, or an unreadable cwd entry when it is null. */
  const proc1 = (pid: number, target: string | null) => {
    mkdirSync(join(proc, String(pid)));
    if (target === null) writeFileSync(join(proc, String(pid), "cwd"), "");
    else symlinkSync(target, join(proc, String(pid), "cwd"));
  };
  const run = (paths: string[], limitS = 45, cwd?: string, procDir: string = proc) =>
    exec({
      cmd: "/bin/sh",
      args: ["-c", stopStacksScript(limitS), "sh", ...paths],
      purpose: "test: the stop step skips a busy worktree",
      // hygiene-allow real-deadline: a kill limit for a command that ends at once.
      timeoutMs: 20_000,
      ...(cwd === undefined ? {} : { cwd }),
      env: childEnv(root, { PATH: `${bin}:${tools}`, DEVD_PROC: procDir }),
    });
  return { root, proc, stops, proc1, run };
}

test("a stack under a path is not stopped while a process runs at the path root", async () => {
  const wt = "/wt/FRX-1";
  const d = setup([`${wt}/e2e`]);
  d.proc1(4001, wt);
  const res = await d.run([wt]);
  expect(res.exitCode).toBe(0);
  expect(d.stops()).toEqual([]);
});

test("a stack with no process in its path is stopped", async () => {
  const wt = "/wt/FRX-1";
  const d = setup([`${wt}/e2e`]);
  d.proc1(4001, "/elsewhere");
  await d.run([wt]);
  expect(d.stops()).toEqual(["stop c0"]);
});

test("a busy stack leaves a sibling with a shorter name stopped", async () => {
  const d = setup(["/wt/FRX-1711", "/wt/FRX-171"]);
  d.proc1(4001, "/wt/FRX-1711/sub");
  await d.run(["/wt/FRX-1711", "/wt/FRX-171"]);
  expect(d.stops()).toEqual(["stop c1"]);
});

test("the script and its parents do not count as busy, in a fake and in the real /proc", async () => {
  const fake = setup(["/wt/FRX-1/e2e"], "/wt/FRX-1");
  await fake.run(["/wt/FRX-1"], 45, undefined, join(fake.root, "proc"));
  // The fake entries exist, so an empty fake /proc cannot pass.
  expect(readdirSync(fake.proc).length).toBeGreaterThan(0);
  expect(fake.stops()).toEqual(["stop c0"]);

  const wt = join(tempDir("devd-busy-wt-"), "wt");
  mkdirSync(join(wt, "e2e"), { recursive: true });
  const live = setup([join(wt, "e2e")]);
  await live.run([wt], 45, join(wt, "e2e"), "/proc");
  expect(live.stops()).toEqual(["stop c0"]);
});

test("an unreadable cwd is ignored, and a deleted suffix is dropped", async () => {
  const unreadable = setup(["/wt/FRX-1/e2e"]);
  unreadable.proc1(4001, null);
  await unreadable.run(["/wt/FRX-1"]);
  expect(unreadable.stops()).toEqual(["stop c0"]);

  const deleted = setup(["/wt/FRX-1/e2e"]);
  deleted.proc1(4001, "/wt/FRX-1 (deleted)");
  await deleted.run(["/wt/FRX-1"]);
  expect(deleted.stops()).toEqual([]);
});

test("the step exits 0 for a busy stack and 1 after the time limit kill", async () => {
  const busy = setup(["/wt/FRX-1/e2e"]);
  busy.proc1(4001, "/wt/FRX-1");
  expect((await busy.run(["/wt/FRX-1"])).exitCode).toBe(0);

  const slow = setup([]);
  // hygiene-allow real-deadline: a hang that the 1 s limit kills.
  writeFileSync(join(slow.root, "bin", "docker"), "#!/bin/sh\nexec sleep 30\n");
  chmodSync(join(slow.root, "bin", "docker"), 0o755);
  linkInto(join(slow.root, "tools"), "sleep", Bun.which("sleep", { PATH: "/usr/bin:/bin" }) ?? "");
  expect((await slow.run(["/wt/FRX-1"], 1)).exitCode).toBe(1);
});
