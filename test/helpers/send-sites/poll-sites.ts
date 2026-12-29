/** The send sites of `src/poll`: the checks of the poll pass and the owner's reply and push paths. */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { checkDisk } from "../../../src/poll/disk-check.ts";
import { checkLogins } from "../../../src/poll/login-check.ts";
import { checkMemory, type MemoryCheckDeps } from "../../../src/poll/memory-check.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { specCapReminders } from "../../../src/poll/spec-cap-reminders.ts";
import { checkTickStall, tellStaleTick } from "../../../src/poll/tick-stage.ts";
import { cosRig } from "../cos-rig.ts";
import { fakeWorker } from "../fake-worker.ts";
import { fakeProbe } from "../preflight.ts";
import { receiveOnly } from "../send-only-transport.ts";
import { tempDir } from "../tmp.ts";
import { addSession, NOW, type Row, type Site } from "./kit.ts";
import { fileStore, ranOn } from "./tick-kit.ts";

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

const MIN = 60_000;
const KIB = 1;
const TOTAL = 1000 * 1024 * KIB;
const BOOT = "boot-1";

/** A memory check over a fake `/proc` and a real snapshot folder. `read` sets what the `/proc` shows. */
function memoryDeps(
  store: ReturnType<typeof fileStore>,
  read: { avail: number; oom: number },
): MemoryCheckDeps {
  const home = tempDir();
  return {
    store,
    home,
    runCommand: async (cmd) =>
      cmd === "ps"
        ? { ok: true, text: "  PID   RSS COMMAND\n  22  9000 big\n" }
        : { ok: true, text: "Id=devd-work.slice\nMemoryCurrent=123\n" },
    nowMs: () => NOW,
    random: () => "r1",
    warn: () => {},
    fs: {
      readText: (path) => {
        if (path === "/proc/meminfo")
          return `MemTotal:       ${TOTAL} kB\nMemFree: 1 kB\nMemAvailable:   ${read.avail * 1024} kB\n`;
        if (path === "/proc/vmstat") return `nr_free_pages 1\noom_kill ${read.oom}\npgfault 3\n`;
        if (path === "/proc/sys/kernel/random/boot_id") return `${BOOT}\n`;
        return readFileSync(path, "utf8");
      },
      mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
      writeNew: (path, text) => writeFileSync(path, text, { flag: "wx", mode: 0o600 }),
      remove: (path) => rmSync(path, { force: true }),
      list: (dir) => readdirSync(dir),
      mtimeMs: (path) => statSync(path).mtimeMs,
    },
  };
}

export const POLL_SITES: Site[] = [
  {
    id: "poll/disk-check.ts:checkDisk:disk-low",
    rows: row("disk-low", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () =>
        checkDisk({ store, home: "/h", freeDiskBytes: () => 1 * 2 ** 30, warn: () => {} }),
      );
    },
  },
  {
    id: "machines/health.ts:recordLogin:login-missing",
    rows: row("login-missing", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      return ranOn(store, () =>
        checkLogins({
          store,
          clock,
          config: { machines: {} },
          machine: {
            clock,
            logger: new MemoryLogger(clock),
            env: { PATH: "/bin" },
            which: () => "/bin/x",
            probe: fakeProbe({ claudeLoggedIn: async () => false }),
          },
          worker: fakeWorker([]),
          lockDir: join(tempDir(), "locks"),
          warn: () => {},
        }),
      );
    },
  },
  {
    id: "poll/memory-check.ts:decideLow:memory-low",
    rows: row("memory-low", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      // 5% of the memory is available, under the 10% limit.
      return ranOn(store, () => checkMemory(memoryDeps(store, { avail: 50, oom: 0 })));
    },
  },
  {
    id: "poll/memory-check.ts:decideOom:memory-oom",
    rows: row("memory-oom", "em"),
    run: async () => {
      const store = fileStore(new FakeClock(NOW));
      // The first reading stores the count; the next one finds two kills more.
      await checkMemory(memoryDeps(store, { avail: 900, oom: 0 }));
      return ranOn(store, () => checkMemory(memoryDeps(store, { avail: 900, oom: 2 })));
    },
  },
  {
    id: "poll/owner-push.ts:startEmOwnerReads:owner-push-backlog",
    rows: row("owner-push-backlog", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: "owner",
        text: "which size?",
      });
      return ranOn(store, () =>
        pushOwnerMessages({
          store,
          clock,
          config: {},
          env: {},
          lockDir: join(tempDir(), "locks"),
          warn: () => {},
        }),
      );
    },
  },
  {
    id: "poll/cos-loop.ts:storeDigest:session-tell",
    rows: row("session-tell", "owner"),
    only: "session-tell",
    run: () => {
      const rig = cosRig();
      rig.addEm();
      return ranOn(rig.store, () => rig.pass());
    },
  },
  {
    id: "poll/cos-loop.ts:storeDigest:page-publish",
    rows: row("page-publish", "em"),
    only: "page-publish",
    run: () => {
      const rig = cosRig();
      rig.addEm();
      return ranOn(rig.store, () => rig.pass());
    },
  },
  {
    id: "poll/owner-reply.ts:storePlain:owner-line",
    rows: row("owner-line", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const lockDir = join(tempDir(), "locks");
      mkdirSync(lockDir, { recursive: true });
      return ranOn(store, () =>
        readOwnerReplies({
          store,
          clock,
          config: { owner_push: { transport_url: "http://owner.test" } },
          env: {},
          lockDir,
          warn: () => {},
          transport: receiveOnly([{ id: 1, cursor: 2, text: "please go on", replyTo: null }]),
        }),
      );
    },
  },
  {
    id: "poll/poll.ts:storeEscalation:ask-escalated",
    rows: row("ask-escalated", "em"),
    run: async () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:MOX-1", card_id: "MOX-1", project: "devd" });
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:MOX-1",
        to: "tl:devd",
        text: "which way?",
      });
      clock.advance(31 * MIN);
      return ranOn(store, () =>
        pollOnce({
          store,
          clock,
          config: { machines: { hq: { slots: 4 } }, projects: { devd: { repo: "/r" } } },
          env: {},
          tracker: () => {
            throw new Error("no tracker");
          },
        }),
      );
    },
  },
  {
    id: "poll/spec-cap-reminders.ts:specCapReminders:spec-cap-digest",
    rows: row("spec-cap-digest", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const message = store.addMessage({
        kind: "spec-cap-notice",
        type: "message",
        from: "devd",
        to: "em",
        text: "the spec cap of A-1 is reached",
      });
      store.appendEvent("spec.cap-noticed", { card: "A-1", message });
      clock.advance(11 * MIN);
      return ranOn(store, () => specCapReminders(store, clock));
    },
  },
  {
    id: "poll/tick-stage.ts:tellStaleTick:tick-stale",
    rows: row("tick-stale", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.appendEvent("tick.beat", {});
      clock.advance(20 * MIN);
      return ranOn(store, () => tellStaleTick(store, clock, {}));
    },
  },
  {
    id: "poll/tick-stage.ts:checkTickStall:tick-stale",
    rows: row("tick-stale", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.appendEvent("tick.run", {});
      clock.advance(20 * MIN);
      return ranOn(store, () => checkTickStall(store, clock));
    },
  },
];
