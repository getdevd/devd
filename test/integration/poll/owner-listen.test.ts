import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { Store } from "../../../src/core/store.ts";
import { buildHostBinary, exec, execHeld } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { pollUntil, pollUntilAsync, realClock } from "../../helpers/race.ts";
import { tempDir, tmuxTempDir } from "../../helpers/tmp.ts";

// The longest chain of waits in the test: the pane rig starts (5 s for the socket and 5 s
// for the prompt), the answer, the offset and the typed text show within 10 s each, the
// second listener takes the lock within 10 s, and the rig stops (5 s + 2 s + 2 s): 49 s.
// The file budget is 60 s.
setDefaultTimeout(58_000);
const SEEN_MS = 10_000;
const RUN_MS = 45_000;
/** The id is short: a tmux socket path over 107 bytes does not work. */
const ID = "ol-1";
const SOCKET = `devd-${ID}`;
const RULE = "─".repeat(40);

/**
 * The EM's pane: a prompt box like the one the runner reads, a bash script that reads the
 * first typed line and then every other line, and writes each line to the file in `$1`.
 */
const SCRIPT = `RULE='${RULE}'
box() { printf '%s\\n' "$RULE"; printf '\\033[39m❯\\302\\240%s\\n' "$1"; printf '%s\\n' "$RULE"; }
box ""
printf '\\033[2A\\r\\033[2C'
IFS= read -e -r line
printf '%s\\n' "$line" >> "$1"
printf '\\n'; box ""
end=$((SECONDS + 40))
while [ $SECONDS -lt $end ]; do
  if IFS= read -t 1 -r more; then printf '%s\\n' "$more" >> "$1"; fi
done
`;

/** A fake owner transport: one press of ask 1 as reply 11, then an empty long poll that ends in 500 ms. */
function fakeOwner(ask: number) {
  /** When set, the server serves reply 11 again whatever the cursor, as after a lost confirmation. */
  const state = { replay: false };
  const requests: { method: string; body: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").pop() ?? "";
      const body = z.record(z.string(), z.unknown()).parse(await req.json());
      requests.push({ method, body });
      if (method === "receive") {
        const cursor = typeof body.cursor === "number" ? body.cursor : 0;
        if (cursor <= 11 || state.replay) {
          return Response.json({
            ok: true,
            replies: [
              {
                id: 11,
                cursor: 12,
                text: null,
                reply_to: null,
                press: { ask, answer: "Yes" },
              },
            ],
            next: 12,
          });
        }
        // hygiene-allow real-deadline: the fake server plays a long poll that finds no reply.
        await realClock.sleep(500);
        return Response.json({ ok: true, replies: [], next: cursor });
      }
      return Response.json({ ok: true });
    },
  });
  return { server, requests, state, url: `http://127.0.0.1:${server.port}` };
}

test("the listener stores a press, tick types it, and the lock survives a kill -9", async () => {
  const dir = tempDir();
  const home = join(dir, "home");
  const tmuxDir = tmuxTempDir();
  const typedFile = join(dir, "typed");
  const paneEnv = childEnv(dir, { TMUX_TMPDIR: tmuxDir, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" });
  const tmux = (...args: string[]) =>
    exec({
      cmd: tool("tmux"),
      args: ["-L", SOCKET, ...args],
      purpose: "test: run tmux on the EM pane's socket",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: 5_000,
      env: paneEnv,
    });
  const server = execHeld({
    cmd: tool("tmux"),
    args: ["-L", SOCKET, "-D"],
    purpose: "test: the tmux server of the EM pane",
    // hygiene-allow real-deadline: cleanup cancels the server before this limit.
    timeoutMs: 120_000,
    env: paneEnv,
  });
  const holders: { cancel: () => Promise<void> }[] = [];
  let owner: ReturnType<typeof fakeOwner> | undefined;
  try {
    const binary = await buildHostBinary();
    const socket = join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`, SOCKET);
    expect(await pollUntil(() => existsSync(socket), SEEN_MS / 2)).toBe(true);
    const script = join(dir, "prompt.sh");
    writeFileSync(script, SCRIPT);
    const started = await tmux(
      "new-session",
      "-d",
      "-s",
      SOCKET,
      "--",
      tool("bash"),
      script,
      typedFile,
    );
    expect(started.stderr).toBe("");
    expect(started.exitCode).toBe(0);
    const boxed = async () =>
      (await tmux("capture-pane", "-p", "-J", "-t", SOCKET)).stdout.includes("❯");
    expect(await pollUntilAsync(boxed, SEEN_MS / 2)).toBe(true);
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: { slots: 4, disk: { critical_free_gib: 1 } } },
      }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const now = realClock.now();
    const opened = Store.open(dbPath, new FakeClock(now));
    if (!opened.ok) throw new Error(opened.error.kind);
    const setup = opened.value;
    setup.insertSession({
      session_id: ID,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: now,
    });
    setup.setIdleSince(ID, now);
    const ask = setup.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "Ship it?",
    });
    setup.appendEvent("owner.push", { message: ask, telegram: 900 });
    setup.close();

    owner = fakeOwner(ask);
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: { slots: 4, disk: { critical_free_gib: 1 } } },
        owner_push: { transport_url: owner.url },
      }),
    );
    const env = childEnv(home, {
      TMUX_TMPDIR: tmuxDir,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    });
    const listen = () => {
      const held = execHeld({
        cmd: binary,
        args: ["poll", "--listen"],
        purpose: "test: the real owner listener",
        timeoutMs: RUN_MS,
        env,
      });
      holders.push(held);
      return held;
    };
    const check = () => {
      const read = Store.open(dbPath, new FakeClock(1_000));
      if (!read.ok) throw new Error(read.error.kind);
      const s = read.value;
      try {
        return {
          answers: s.messagesOf(["owner"]).filter((m) => m.reply_to !== null),
          offset: s.newestEventOfKind("owner.reply-offset")?.data.offset,
        };
      } finally {
        s.close();
      }
    };

    const typed = () => (existsSync(typedFile) ? readFileSync(typedFile, "utf8") : "");
    // One 10 s deadline, recorded before either listener starts, covers the contention, the
    // answer, the offset and the typed text.
    const startedAt = realClock.now();
    const remaining = () => Math.max(0, SEEN_MS - (realClock.now() - startedAt));
    // Two real listeners start together: the lock lets exactly one run, the other exits at once.
    const a = listen();
    const b = listen();
    const ended = { a: false, b: false };
    void a.done.then(() => {
      ended.a = true;
    });
    void b.done.then(() => {
      ended.b = true;
    });
    expect(await pollUntil(() => ended.a || ended.b, remaining())).toBe(true);
    const loser = ended.a ? a : b;
    expect((await loser.done).exitCode).toBe(1);
    const first = loser === a ? b : a;
    const all = () => check().answers.length === 1 && check().offset === 12;
    expect(await pollUntil(all, remaining())).toBe(true);
    expect(check().answers[0]?.text).toBe("Yes");
    expect(typed()).toBe("");
    const tick = await exec({
      cmd: binary,
      args: ["tick"],
      purpose: "test: deliver the stored reply",
      timeoutMs: SEEN_MS,
      env,
    });
    expect(tick.exitCode).toBe(0);
    expect(await pollUntil(() => typed().includes("devd: new message"), remaining())).toBe(true);
    expect(owner.requests.some((q) => q.method === "receive" && q.body.timeout === 25)).toBe(true);
    expect(typed()).toContain("run devd inbox");

    const firstPid = first.pid();
    if (firstPid === null) throw new Error("the listener did not start");
    process.kill(firstPid, "SIGKILL");
    await first.done;

    // The transport serves the same press again to the restarted listener.
    const typedBefore = typed();
    owner.state.replay = true;
    const requestsBefore = owner.requests.length;
    const second = listen();
    const lock = join(home, ".devd", "locks", "owner-reply.lock");
    const holder = async () => {
      const got = await acquireLock(lock, { timeoutMs: 0 }, { clock: realClock });
      if (got.ok) {
        got.value.release();
        return null;
      }
      return got.error.kind === "held" ? got.error.holderPid : null;
    };
    // The listener takes the lock before its first request, so a probe made earlier could make it exit.
    expect(
      await pollUntil(
        () => owner?.requests.slice(requestsBefore).some((q) => q.method === "receive") ?? false,
        SEEN_MS,
      ),
    ).toBe(true);
    expect(await holder()).toBe(second.pid());
    expect(check().answers).toHaveLength(1);
    expect(check().offset).toBe(12);
    expect(typed()).toBe(typedBefore);
  } finally {
    for (const h of holders) await h.cancel();
    owner?.server.stop(true);
    await tmux("kill-server");
    await server.cancel();
  }
});
