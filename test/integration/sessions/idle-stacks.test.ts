import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { idleStackPaths, stopStacksScript } from "../../../src/sessions/worktrees.ts";
import { exec, linkInto } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMPOSE_DIR = "com.docker.compose.project.working_dir";

function store(): Store {
  const s = Store.open(join(tempDir("devd-stacks-"), "db"), new FakeClock(1_000), {});
  if (!s.ok) throw new Error("store");
  return s.value;
}

function session(
  s: Store,
  id: string,
  card: string,
  machine: string,
  status: SessionRow["status"],
  cwd: string,
) {
  s.insertSession({
    session_id: id,
    name: `eng:${card}:${id}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine,
    runtime: "remote",
    handle: id,
    cwd,
    status,
    started_at: 1,
  });
}

const wt = (card: string) => `/r/.devd/worktrees/${card}`;

test("only the worktrees of cards with no live session on the machine are listed", () => {
  const s = store();
  for (const card of ["X", "Y", "Z", "R", "N"])
    s.recordWorktree({
      card_id: card,
      machine: "m",
      path: wt(card),
      branch: `devd/${card}`,
      created_at: 1,
      ...(card === "R" ? { retained: true } : {}),
    });
  s.recordWorktree({
    card_id: "W",
    machine: "other",
    path: wt("W"),
    branch: "devd/W",
    created_at: 1,
  });
  session(s, "x", "X", "m", "gone", wt("X"));
  session(s, "y", "Y", "m", "running", wt("Y"));
  session(s, "z", "Z", "m", "waiting-in-hook", wt("Z"));
  session(s, "r", "R", "m", "gone", wt("R"));
  // A live session of another card that works inside N's worktree keeps it.
  session(s, "n", "Q", "m", "unreachable", `${wt("N")}/sub`);
  // A worktree nested inside a live session's directory is kept too.
  s.recordWorktree({
    card_id: "V",
    machine: "m",
    path: `${wt("Y")}/nested`,
    branch: "devd/V",
    created_at: 1,
  });
  session(s, "v", "V", "m", "gone", `${wt("Y")}/nested`);
  // A gone card's worktree that holds a live card's worktree is kept, wherever that session works.
  s.recordWorktree({ card_id: "P", machine: "m", path: "/p", branch: "devd/P", created_at: 1 });
  session(s, "p", "P", "m", "gone", "/p");
  s.recordWorktree({
    card_id: "L",
    machine: "m",
    path: "/p/inner",
    branch: "devd/L",
    created_at: 1,
  });
  session(s, "l", "L", "m", "running", "/elsewhere");
  expect(idleStackPaths(s, "m")).toEqual([wt("X")]);
  expect(idleStackPaths(s, "other")).toEqual([wt("W")]);
});

/** A fake `docker` with three running compose containers; it logs each call. */
function fakeDocker(dirs: readonly string[]) {
  const root = tempDir("devd-stacks-bin-");
  const bin = join(root, "bin");
  const log = join(root, "calls");
  mkdirSync(bin);
  writeFileSync(log, "");
  const body = [
    "#!/bin/sh",
    `echo "$*" >> "${log}"`,
    'case "$1" in',
    `  ps) [ "$2" = -q ] || exit 1; printf '${dirs.map((_, i) => `c${i}`).join("\\n")}\\n' ;;`,
    "  inspect)",
    `    [ "$3" = '{{index .Config.Labels "${COMPOSE_DIR}"}}' ] || exit 1`,
    "    for last; do :; done",
    '    case "$last" in',
    ...dirs.map((d, i) => `      c${i}) echo "${d}" ;;`),
    "    esac ;;",
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(bin, "docker"), body, { mode: 0o755 });
  const tools = join(root, "tools");
  for (const name of ["sh", "timeout", "readlink"])
    linkInto(tools, name, Bun.which(name, { PATH: "/usr/bin:/bin" }) ?? `/usr/bin/${name}`);
  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { root, path: `${bin}:${tools}`, calls };
}

test("a container is stopped only when its compose directory is a listed path or under one", async () => {
  const d = fakeDocker(["/w/FRX-1624", "/w/FRX-1624/sub", "/w/FRX-16245", "/w/FRX-1"]);
  const res = await exec({
    cmd: "/bin/sh",
    args: ["-c", `${stopStacksScript()}; echo done`, "sh", "/w/FRX-1624", "/w/FRX-16"],
    purpose: "test: the stop step of idle stacks",
    // hygiene-allow real-deadline: a kill limit for a command that ends at once.
    timeoutMs: 20_000,
    env: childEnv(d.root, { PATH: d.path }),
  });
  expect(res.stdout).toBe("done\n");
  expect(d.calls().filter((c) => c.startsWith("stop "))).toEqual(["stop c0", "stop c1"]);
  expect(d.calls().some((c) => c.startsWith("rm"))).toBe(false);
});

test("the stop step is killed under the command timeout", () => {
  expect(stopStacksScript()).toStartWith("timeout -s KILL 45 sh -c '");
});

/** A tool dir whose fake `docker ps` sleeps for `hangS` seconds, then lists nothing. */
function slowDocker(hangS: number) {
  const root = tempDir("devd-stacks-slow-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$1" = ps ] && exec sleep ${hangS}\nexit 0\n`, {
    mode: 0o755,
  });
  const tools = join(root, "tools");
  for (const name of ["sh", "timeout", "sleep"])
    linkInto(tools, name, Bun.which(name, { PATH: "/usr/bin:/bin" }) ?? `/usr/bin/${name}`);
  return { root, path: `${bin}:${tools}` };
}

test("the stop step exits 1 only when its limit killed it", async () => {
  const run = async (hangS: number) => {
    const d = slowDocker(hangS);
    return exec({
      cmd: "/bin/sh",
      args: ["-c", stopStacksScript(1), "sh", "/w/X"],
      purpose: "test: the stop step's exit status",
      // hygiene-allow real-deadline: a kill limit for a step bounded at 1 s.
      timeoutMs: 20_000,
      env: childEnv(d.root, { PATH: d.path }),
    });
  };
  expect((await run(30)).exitCode).toBe(1);
  expect((await run(0)).exitCode).toBe(0);
});
