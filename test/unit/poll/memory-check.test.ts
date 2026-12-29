import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { MemoryCheckDeps } from "../../../src/poll/memory-check.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The module is loaded here, so a base without it fails by assertion in each test.
const loaded = await import("../../../src/poll/memory-check.ts").catch(() => null);
async function checkMemory(deps: MemoryCheckDeps): Promise<void> {
  expect(loaded?.checkMemory).toBeDefined();
  await loaded?.checkMemory(deps);
}

const KIB = 1;
const TOTAL = 1000 * 1024 * KIB;
const BOOT = "boot-1";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);

const PS = [
  "  PID   RSS COMMAND",
  "  11   500 small",
  "  22  9000 big",
  "  33  7000 mid",
  "  44  100 tiny",
  "  55  8000 large",
  "  66  6000 six",
  "  77  5000 seven",
].join("\n");
const SHOW =
  "Id=devd-work.slice\nMemoryCurrent=123\n\nId=devd-session-x.service\nMemoryCurrent=[not set]\n";

type Reads = { avail?: number | null; oom?: number | null; boot?: string };

function world(over: { lowPercent?: number; dbPath?: string; ps?: string } = {}) {
  const home = tempDir();
  const dbPath = over.dbPath ?? join(tempDir(), "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const reads: Reads = { avail: 500, oom: 0, boot: BOOT };
  const warnings: string[] = [];
  const commands: { cmd: string; args: string[]; limits: unknown }[] = [];
  const fail = { ps: false, systemctl: false, write: false };
  let n = 0;
  const fs: NonNullable<MemoryCheckDeps["fs"]> = {
    readText: (path) => {
      if (path === "/proc/meminfo") {
        if (reads.avail === null) throw new Error("EACCES: meminfo");
        return `MemTotal:       ${TOTAL} kB\nMemFree: 1 kB\nMemAvailable:   ${(reads.avail ?? 0) * 1024} kB\n`;
      }
      if (path === "/proc/vmstat") {
        if (reads.oom === null) throw new Error("EACCES: vmstat");
        return `nr_free_pages 1\noom_kill ${reads.oom}\npgfault 3\n`;
      }
      if (path === "/proc/sys/kernel/random/boot_id") return `${reads.boot}\n`;
      return readFileSync(path, "utf8");
    },
    mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
    writeNew: (path, text) => {
      if (fail.write) throw new Error("ENOSPC");
      writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    },
    remove: (path) => rmSync(path, { force: true }),
    list: (dir) => readdirSync(dir),
    mtimeMs: (path) => statSync(path).mtimeMs,
  };
  const deps = (): MemoryCheckDeps => ({
    store,
    home,
    ...(over.lowPercent === undefined ? {} : { lowPercent: over.lowPercent }),
    runCommand: async (cmd, args, limits) => {
      commands.push({ cmd, args, limits });
      if (cmd === "ps")
        return fail.ps ? { ok: false, error: "ps broke" } : { ok: true, text: over.ps ?? PS };
      return fail.systemctl ? { ok: false, error: "no bus" } : { ok: true, text: SHOW };
    },
    nowMs: () => NOW,
    random: () => `r${++n}`,
    warn: (line) => warnings.push(line),
    fs,
  });
  const poll = () => checkMemory(deps());
  const dir = join(home, "memory");
  const files = () => (existsSync(dir) ? readdirSync(dir) : []);
  const messages = () => store.messagesOf(["em"]);
  const kinds = () =>
    store.eventsOfKind("memory.flag", "memory.clear", "memory.oom").map((e) => e.kind);
  return {
    store,
    home,
    dir,
    reads,
    warnings,
    commands,
    fail,
    poll,
    deps,
    files,
    messages,
    kinds,
    dbPath,
  };
}

describe("checkMemory: low memory", () => {
  test("a first low reading stores one BLOCKED message, a memory.flag and a snapshot file", async () => {
    const w = world();
    w.reads.avail = 50; // 5% of 1000 MiB
    await w.poll();
    const [m, ...rest] = w.messages();
    expect(rest).toEqual([]);
    if (m === undefined) throw new Error("no owner message");
    expect(m.from_addr).toBe("poll");
    expect(w.store.pushRefusalOf(m)).toBeNull();
    const text = m?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text.startsWith("BLOCKED")).toBe(true);
    expect(w.kinds()).toEqual(["memory.flag"]);
    const [file, ...more] = w.files();
    expect(more).toEqual([]);
    expect(text).toContain(join(w.dir, file ?? ""));
    expect(statSync(join(w.dir, file ?? "")).mode & 0o777).toBe(0o600);
    expect(file).toMatch(/^2026-11-25T12-00-00Z-r\d+\.txt$/);
  });

  test("the snapshot lists the largest processes first and the devd units, with the fixed commands", async () => {
    const w = world();
    w.reads.avail = 50;
    await w.poll();
    const body = readFileSync(join(w.dir, w.files()[0] ?? ""), "utf8");
    const pids = [...body.matchAll(/^(\d+) \d+ \w+$/gm)].map((x) => x[1]);
    expect(pids).toEqual(["22", "55", "33", "66", "77", "11", "44"]);
    expect(body).toContain("devd-work.slice MemoryCurrent=123");
    expect(body).toContain("devd-session-x.service MemoryCurrent=[not set]");
    expect(w.commands).toEqual([
      {
        cmd: "ps",
        args: ["-eo", "pid,rss,comm", "--sort=-rss"],
        // hygiene-allow real-deadline: the test only compares the limit the check passes; nothing waits.
        limits: { timeoutMs: 5000, maxOutputBytes: 65536 },
      },
      {
        cmd: "systemctl",
        args: ["--user", "show", "devd-work.slice", "devd-*", "-p", "Id,MemoryCurrent"],
        // hygiene-allow real-deadline: the test only compares the limit the check passes; nothing waits.
        limits: { timeoutMs: 5000, maxOutputBytes: 65536 },
      },
    ]);
  });

  test("the snapshot holds the 20 largest of 25 processes and the message names the largest 5", async () => {
    // 25 processes in a shuffled order: pid p has RSS p * 100.
    const order = [
      7, 19, 1, 25, 13, 4, 22, 10, 16, 2, 24, 8, 20, 5, 14, 11, 23, 3, 17, 9, 21, 6, 15, 12, 18,
    ];
    const ps = ["  PID   RSS COMMAND", ...order.map((p) => `  ${p} ${p * 100} proc${p}`)].join(
      "\n",
    );
    const w = world({ ps });
    w.reads.avail = 50;
    await w.poll();
    const body = readFileSync(join(w.dir, w.files()[0] ?? ""), "utf8");
    const rows = [...body.matchAll(/^(\d+) (\d+) (proc\d+)$/gm)].map((x) => x.slice(1, 4));
    const largest = Array.from({ length: 20 }, (_, i) => 25 - i);
    expect(rows).toEqual(largest.map((p) => [String(p), String(p * 100), `proc${p}`]));
    const text = w.messages()[0]?.text ?? "";
    expect(text).toContain(
      "Largest by RSS: 25 proc25 2500 KiB; 24 proc24 2400 KiB; 23 proc23 2300 KiB; 22 proc22 2200 KiB; 21 proc21 2100 KiB.",
    );
  });

  test("a snapshot path that already exists is kept when the write is refused", async () => {
    const w = world();
    w.reads.avail = 50;
    const first = w.deps();
    // Two polls that draw the same random name: the second must not delete the first file.
    await checkMemory({ ...first, random: () => "same" });
    const [file] = w.files();
    w.reads.avail = 500;
    await w.poll(); // clears the flag
    w.reads.avail = 50;
    await checkMemory({ ...first, random: () => "same" });
    expect(w.files()).toEqual(file === undefined ? [] : [file]);
    expect(file).toBeDefined();
    expect(w.warnings.some((x) => x.includes("snapshot was not written"))).toBe(true);
  });

  test("a second low reading while flagged stores nothing and takes no snapshot", async () => {
    const w = world();
    w.reads.avail = 50;
    await w.poll();
    await w.poll();
    expect(w.messages()).toHaveLength(1);
    expect(w.files()).toHaveLength(1);
    expect(w.commands).toHaveLength(2);
  });

  test("a reading under threshold plus 10 keeps the flag; at it, the flag clears with no message", async () => {
    const w = world();
    w.reads.avail = 50;
    await w.poll();
    w.reads.avail = 190; // 19%: between the threshold and threshold + 10
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag"]);
    w.reads.avail = 200; // 20%
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag", "memory.clear"]);
    expect(w.messages()).toHaveLength(1);
    w.reads.avail = 50; // low again after a clear: one new message
    await w.poll();
    expect(w.messages()).toHaveLength(2);
  });

  test("the threshold is memory_low_percent and a reading at it is not low", async () => {
    const w = world({ lowPercent: 20 });
    w.reads.avail = 200; // exactly 20%
    await w.poll();
    expect(w.messages()).toHaveLength(0);
    w.reads.avail = 199;
    await w.poll();
    expect(w.messages()).toHaveLength(1);
  });

  test("a failed command is named in the file and the message; the message still goes out", async () => {
    const w = world();
    w.reads.avail = 50;
    w.fail.ps = true;
    w.fail.systemctl = true;
    await w.poll();
    const body = readFileSync(join(w.dir, w.files()[0] ?? ""), "utf8");
    expect(body).toContain("ps failed: ps broke");
    expect(body).toContain("systemctl failed: no bus");
    expect(w.messages()).toHaveLength(1);
  });

  test("a snapshot that cannot be written still gives the message, says so, and leaves no file", async () => {
    const w = world();
    w.reads.avail = 50;
    w.fail.write = true;
    await w.poll();
    const [m] = w.messages();
    expect(m?.text ?? "").toContain("could not be written");
    expect(w.files()).toEqual([]);
    expect(w.warnings.some((x) => x.includes("snapshot was not written"))).toBe(true);
  });

  test("a snapshot file older than 30 days is removed at the next write; a newer one stays", async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true });
    const old = join(w.dir, "old.txt");
    const fresh = join(w.dir, "fresh.txt");
    writeFileSync(old, "x");
    writeFileSync(fresh, "x");
    utimesSync(old, (NOW - 31 * DAY) / 1000, (NOW - 31 * DAY) / 1000);
    utimesSync(fresh, (NOW - 29 * DAY) / 1000, (NOW - 29 * DAY) / 1000);
    w.reads.avail = 50;
    await w.poll();
    expect(w.files().sort()).toEqual(
      ["fresh.txt", w.files().find((f) => f.startsWith("2026")) ?? ""].sort(),
    );
  });

  test("an unreadable /proc/meminfo is one warning per poll and does not stop the OOM signal", async () => {
    const w = world();
    w.reads.avail = null;
    await w.poll();
    expect(w.warnings.filter((x) => x.includes("low memory"))).toHaveLength(1);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 0,
    });
  });
});

describe("checkMemory: kernel OOM kills", () => {
  test("the first reading only records a baseline and sends no message", async () => {
    const w = world();
    w.reads.oom = 7;
    await w.poll();
    expect(w.messages()).toEqual([]);
    expect(w.commands).toEqual([]);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 7,
    });
  });

  test("a rise gives one message that counts the kills, a memory.oom and a new count", async () => {
    const w = world();
    w.reads.oom = 7;
    await w.poll();
    w.reads.oom = 9;
    await w.poll();
    const [m, ...rest] = w.messages();
    expect(rest).toEqual([]);
    const text = m?.text ?? "";
    expect(text).toContain("2 out-of-memory kills");
    expect(text.startsWith("BLOCKED")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(400);
    expect(w.kinds()).toEqual(["memory.oom"]);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 9,
    });
    await w.poll();
    expect(w.messages()).toHaveLength(1);
  });

  test("a new boot id only records a new baseline, even when the count is lower", async () => {
    const w = world();
    w.reads.oom = 7;
    await w.poll();
    w.reads.boot = "boot-2";
    w.reads.oom = 1;
    await w.poll();
    expect(w.messages()).toEqual([]);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: "boot-2",
      count: 1,
    });
  });

  test("an unreadable /proc/vmstat warns once and leaves the low-memory signal working", async () => {
    const w = world();
    w.reads.oom = null;
    w.reads.avail = 50;
    await w.poll();
    expect(w.warnings.filter((x) => x.includes("kernel OOM kills"))).toHaveLength(1);
    expect(w.messages()).toHaveLength(1);
  });

  test("low memory and an OOM rise in one poll give two messages and one snapshot each way", async () => {
    const w = world();
    w.reads.oom = 1;
    await w.poll();
    w.reads.oom = 2;
    w.reads.avail = 50;
    await w.poll();
    expect(w.messages()).toHaveLength(2);
    expect(w.kinds().sort()).toEqual(["memory.flag", "memory.oom"]);
  });
});

describe("checkMemory: overlapping polls", () => {
  test("two polls on one database report a low reading once and delete the unused snapshot", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.avail = 50;
    second.reads.avail = 50;
    await Promise.all([first.poll(), second.poll()]);
    expect(first.messages()).toHaveLength(1);
    expect(first.files().length + second.files().length).toBe(1);
  });

  test("two polls on one database report an OOM rise once", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.oom = 1;
    await first.poll();
    first.reads.oom = 3;
    second.reads.oom = 3;
    await Promise.all([first.poll(), second.poll()]);
    expect(first.messages()).toHaveLength(1);
    expect(first.files().length + second.files().length).toBe(1);
  });

  test("a poll acts on the values it reads inside the transaction, not on the first reading", async () => {
    const w = world();
    w.reads.avail = 50;
    const base = w.deps();
    // The reading recovers while the snapshot is taken: the decision sees the fresh value.
    await checkMemory({
      ...base,
      runCommand: async (cmd, args, limits) => {
        w.reads.avail = 500;
        return base.runCommand(cmd, args, limits);
      },
    });
    expect(w.messages()).toEqual([]);
    expect(w.files()).toEqual([]);
  });
});

function fsOf(deps: MemoryCheckDeps): NonNullable<MemoryCheckDeps["fs"]> {
  if (deps.fs === undefined) throw new Error("the world has no fs");
  return deps.fs;
}

/** A gate that holds a poll inside its snapshot commands until the test opens it. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A deps whose snapshot commands wait for `g` first. */
function held(w: ReturnType<typeof world>, g: { opened: Promise<void> }): MemoryCheckDeps {
  const base = w.deps();
  return {
    ...base,
    runCommand: async (cmd, args, limits) => {
      await g.opened;
      return base.runCommand(cmd, args, limits);
    },
  };
}

/** Every owner message names a file that exists, and the directories hold no other file. */
function expectFilesMatchMessages(...ws: ReturnType<typeof world>[]) {
  const named = new Set<string>();
  const [first] = ws;
  for (const m of first?.messages() ?? []) {
    const path = /Snapshot: (\S+)\.( |$)/.exec(m.text)?.[1];
    expect(path).toBeDefined();
    expect(existsSync(path ?? "")).toBe(true);
    named.add(path ?? "");
  }
  const all = ws.flatMap((x) => x.files().map((f) => join(x.dir, f)));
  expect(all.sort()).toEqual([...named].sort());
}

const SHOW3 =
  "Id=devd-work.slice\nMemoryCurrent=111\n\nId=devd-a.service\nMemoryCurrent=222\n\nId=devd-b.service\nMemoryCurrent=333\n";

describe("checkMemory: the report in full", () => {
  test("9% with a same-boot baseline: exact commands, message shape, file content and a quiet second call", async () => {
    const order = [
      7, 19, 1, 25, 13, 4, 22, 10, 16, 2, 24, 8, 20, 5, 14, 11, 23, 3, 17, 9, 21, 6, 15, 12, 18,
    ];
    const ps = ["  PID   RSS COMMAND", ...order.map((p) => `  ${p} ${p * 100} proc${p}`)].join(
      "\n",
    );
    const w = world({ ps });
    await w.poll(); // baseline at 50%
    const base = w.deps();
    const deps: MemoryCheckDeps = {
      ...base,
      runCommand: async (cmd, args, limits) => {
        if (cmd !== "systemctl") return base.runCommand(cmd, args, limits);
        w.commands.push({ cmd, args, limits });
        return { ok: true, text: SHOW3 };
      },
    };
    w.commands.length = 0;
    w.reads.avail = 90; // 9%
    await checkMemory(deps);
    const limits = { timeoutMs: 5000, maxOutputBytes: 65536 }; // hygiene-allow real-deadline: compared only
    expect(w.commands).toEqual([
      { cmd: "ps", args: ["-eo", "pid,rss,comm", "--sort=-rss"], limits },
      {
        cmd: "systemctl",
        args: ["--user", "show", "devd-work.slice", "devd-*", "-p", "Id,MemoryCurrent"],
        limits,
      },
    ]);
    expect(w.kinds()).toEqual(["memory.flag"]);
    const [m, ...rest] = w.messages();
    expect(rest).toEqual([]);
    if (m === undefined) throw new Error("no message");
    expect([m.type, m.from_addr, m.to_addr]).toEqual(["message", "poll", "em"]);
    const cls = w.store.eventsOfKind("owner.push-class").filter((e) => e.data.message === m.id);
    expect(cls.map((e) => [e.data.class, e.data.owner_must_clear])).toEqual([["BLOCKED", true]]);
    const [file, ...more] = w.files();
    expect(more).toEqual([]);
    const path = join(w.dir, file ?? "");
    expect(m.text).toContain(`Snapshot: ${path}.`);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(m.text).toContain(
      "Largest by RSS: 25 proc25 2500 KiB; 24 proc24 2400 KiB; 23 proc23 2300 KiB; 22 proc22 2200 KiB; 21 proc21 2100 KiB.",
    );
    const body = readFileSync(path, "utf8");
    const lines = body.split("\n");
    const procs = lines.filter((l) => /^\d+ \d+ \S+$/.test(l));
    expect(procs).toHaveLength(20);
    expect(procs[0]).toBe("25 2500 proc25");
    expect(procs[19]).toBe("6 600 proc6");
    expect(body).toContain("devd-work.slice MemoryCurrent=111");
    expect(body).toContain("devd-a.service MemoryCurrent=222");
    expect(body).toContain("devd-b.service MemoryCurrent=333");
    expect(lines.filter((l) => l.includes("MemoryCurrent="))).toHaveLength(3);
    // Only pid, RSS and the command name: no command-line arguments in any row.
    expect(lines.filter((l) => /^\d/.test(l)).every((l) => l.split(" ").length === 3)).toBe(true);
    const commandsBefore = w.commands.length;
    await checkMemory(deps); // second call at 9%
    expect(w.kinds()).toEqual(["memory.flag"]);
    expect(w.messages()).toHaveLength(1);
    expect(w.files()).toEqual([file ?? ""]);
    expect(w.commands).toHaveLength(commandsBefore);
  });

  test("at 15% with an open flag nothing happens; 20% clears; 9% flags again", async () => {
    const w = world();
    w.reads.avail = 90;
    await w.poll();
    w.reads.avail = 150;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag"]);
    w.reads.avail = 200;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag", "memory.clear"]);
    expect(w.messages()).toHaveLength(1);
    w.reads.avail = 90;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag", "memory.clear", "memory.flag"]);
    expect(w.messages()).toHaveLength(2);
  });

  test("with memory_low_percent 30 a flag comes at 25% and the clear at 40%", async () => {
    const w = world({ lowPercent: 30 });
    w.reads.avail = 250;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag"]);
    w.reads.avail = 390;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag"]);
    w.reads.avail = 400;
    await w.poll();
    expect(w.kinds()).toEqual(["memory.flag", "memory.clear"]);
    expect(w.messages()).toHaveLength(1);
  });
});

describe("checkMemory: the OOM count, each case", () => {
  test("no baseline: one memory.oom-count and no message; same boot 1 to 3 names 2 kills", async () => {
    const w = world();
    w.reads.oom = 1;
    await w.poll();
    expect(w.store.eventsOfKind("memory.oom-count")).toHaveLength(1);
    expect(w.messages()).toEqual([]);
    expect(w.files()).toEqual([]);
    w.reads.oom = 3;
    await w.poll();
    expect(w.messages()).toHaveLength(1);
    expect(w.messages()[0]?.text).toContain("2 out-of-memory kills");
    expect(w.store.eventsOfKind("memory.oom")).toHaveLength(1);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 3,
    });
    expectFilesMatchMessages(w);
  });

  test("a new boot id with count 0 is a new baseline and no message", async () => {
    const w = world();
    w.reads.oom = 3;
    await w.poll();
    w.reads.boot = "boot-2";
    w.reads.oom = 0;
    await w.poll();
    expect(w.messages()).toEqual([]);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: "boot-2",
      count: 0,
    });
  });

  test("the same boot with a lower count gives nothing and keeps the stored count", async () => {
    const w = world();
    w.reads.oom = 5;
    await w.poll();
    w.reads.oom = 2;
    await w.poll();
    expect(w.messages()).toEqual([]);
    expect(w.kinds()).toEqual([]);
    expect(w.files()).toEqual([]);
    expect(w.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 5,
    });
  });
});

describe("checkMemory: gated overlapping polls", () => {
  test("both read low: one message, and the loser's file is deleted", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.avail = 50;
    second.reads.avail = 50;
    const g = gate();
    const a = checkMemory(held(first, g));
    const b = checkMemory(held(second, g));
    g.open();
    await Promise.all([a, b]);
    expect(first.messages()).toHaveLength(1);
    expect(first.kinds()).toEqual(["memory.flag"]);
    expectFilesMatchMessages(first, second);
    expect(first.files().length + second.files().length).toBe(1);
  });

  test("both read count 3 over a stored 1: one message naming 2 kills", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.oom = 1;
    await first.poll();
    first.reads.oom = 3;
    second.reads.oom = 3;
    const g = gate();
    const a = checkMemory(held(first, g));
    const b = checkMemory(held(second, g));
    g.open();
    await Promise.all([a, b]);
    expect(first.messages()).toHaveLength(1);
    expect(first.messages()[0]?.text).toContain("2 out-of-memory kills");
    expectFilesMatchMessages(first, second);
  });

  test("one reads 3 and one reads 5, the 5 commits first: one message naming 4, stored stays 5", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.oom = 1;
    await first.poll();
    first.reads.oom = 3;
    second.reads.oom = 5;
    const gA = gate();
    const gB = gate();
    const a = checkMemory(held(first, gA));
    const b = checkMemory(held(second, gB));
    gB.open();
    await b;
    gA.open();
    await a;
    expect(first.messages()).toHaveLength(1);
    expect(first.messages()[0]?.text).toContain("4 out-of-memory kills");
    expect(first.store.eventsOfKind("memory.oom")).toHaveLength(1);
    expect(first.store.newestEventOfKind("memory.oom-count")?.data).toEqual({
      boot_id: BOOT,
      count: 5,
    });
    expectFilesMatchMessages(first, second);
  });

  test("a poll that read 9% and finds 25% at the transaction sets no flag and deletes its file", async () => {
    const w = world();
    w.reads.avail = 90;
    const g = gate();
    const a = checkMemory(held(w, g));
    w.reads.avail = 250;
    g.open();
    await a;
    expect(w.messages()).toEqual([]);
    expect(w.kinds()).toEqual([]);
    expect(w.files()).toEqual([]);
  });

  test("a poll that read 5 with no baseline writes nothing when another stores baseline 3 first", async () => {
    const first = world();
    const second = world({ dbPath: first.dbPath });
    first.reads.oom = 5;
    second.reads.oom = 3;
    // After the first poll reads its stored baseline (none), the second poll stores 3.
    let hooked = false;
    const real = first.store;
    const proxy = new Proxy(real, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const out = Reflect.apply(v, target, args);
          if (prop === "newestEventOfKind" && args[0] === "memory.oom-count" && !hooked) {
            hooked = true;
            void second.poll();
          }
          return out;
        };
      },
    });
    await checkMemory({ ...first.deps(), store: proxy });
    expect(hooked).toBe(true);
    expect(first.store.eventsOfKind("memory.oom-count").map((e) => e.data.count)).toEqual([3]);
    expect(first.messages()).toEqual([]);
    expect(first.files()).toEqual([]);
    await first.poll(); // the next poll reports 2, with a snapshot
    expect(first.messages()).toHaveLength(1);
    expect(first.messages()[0]?.text).toContain("2 out-of-memory kills");
    expectFilesMatchMessages(first, second);
  });
});

describe("checkMemory: failures of the snapshot", () => {
  test("a ps that times out is named in the message and the file; so is systemctl", async () => {
    for (const cmd of ["ps", "systemctl"]) {
      const w = world();
      w.reads.avail = 50;
      const base = w.deps();
      await checkMemory({
        ...base,
        runCommand: async (c, a, l) =>
          c === cmd ? { ok: false, error: `${cmd} timed out` } : base.runCommand(c, a, l),
      });
      const text = w.messages()[0]?.text ?? "";
      expect(text).toContain(`${cmd} failed.`);
      expect(readFileSync(join(w.dir, w.files()[0] ?? ""), "utf8")).toContain(
        `${cmd} failed: ${cmd} timed out`,
      );
    }
  });

  test("a write that fails after the file exists leaves no file and the message says so", async () => {
    const w = world();
    w.reads.avail = 50;
    const base = w.deps();
    const fs = fsOf(base);
    await checkMemory({
      ...base,
      fs: {
        ...fs,
        writeNew: (path, text) => {
          writeFileSync(path, text.slice(0, 5), { flag: "wx", mode: 0o600 });
          throw new Error("EIO");
        },
      },
    });
    expect(w.files()).toEqual([]);
    expect(w.messages()[0]?.text).toContain("The snapshot could not be written.");
    expect(w.warnings.filter((x) => x.includes("snapshot was not written"))).toHaveLength(1);
  });

  test("a transaction that throws leaves no file and gives one warning", async () => {
    const w = world();
    w.reads.avail = 50;
    const store = new Proxy(w.store, {
      get(target, prop) {
        if (prop === "atomicallyNow")
          return () => {
            throw new Error("database is locked");
          };
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await checkMemory({ ...w.deps(), store });
    expect(w.files()).toEqual([]);
    expect(w.messages()).toEqual([]);
    expect(w.warnings.filter((x) => x.includes("the report was not stored"))).toHaveLength(1);
  });

  test("a prune error is a warning and the message is still sent", async () => {
    const w = world();
    w.reads.avail = 50;
    const base = w.deps();
    const fs = fsOf(base);
    await checkMemory({
      ...base,
      fs: {
        ...fs,
        list: () => {
          throw new Error("EACCES: list");
        },
      },
    });
    expect(w.warnings.filter((x) => x.includes("old snapshots were not deleted"))).toHaveLength(1);
    expect(w.messages()).toHaveLength(1);
    expectFilesMatchMessages(w);
  });
});

describe("checkMemory: unreadable files with a signal that still works", () => {
  test("an unreadable /proc/meminfo with a count rise: one warning, the OOM message, no low event", async () => {
    const w = world();
    w.reads.oom = 1;
    await w.poll();
    w.reads.avail = null;
    w.reads.oom = 3;
    await w.poll();
    expect(w.warnings.filter((x) => x.includes("low memory"))).toHaveLength(1);
    expect(w.messages()).toHaveLength(1);
    expect(w.messages()[0]?.text).toContain("2 out-of-memory kills");
    expect(w.kinds()).toEqual(["memory.oom"]);
  });

  test("an unreadable /proc/vmstat at 9%: one warning, the low message, no OOM event", async () => {
    const w = world();
    w.reads.oom = null;
    w.reads.avail = 90;
    await w.poll();
    expect(w.warnings.filter((x) => x.includes("kernel OOM kills"))).toHaveLength(1);
    expect(w.messages()).toHaveLength(1);
    expect(w.kinds()).toEqual(["memory.flag"]);
    expect(w.store.eventsOfKind("memory.oom-count")).toEqual([]);
  });
});

describe("devd poll runs the memory check on a Linux HQ only", () => {
  const MODULE = "../../../src/poll/memory-check.ts";
  const real = { ...loaded };
  const calls: number[] = [];
  beforeAll(() => {
    mock.module(MODULE, () => ({
      ...real,
      checkMemory: async () => {
        calls.push(1);
      },
    }));
  });
  afterAll(() => {
    mock.module(MODULE, () => real);
  });

  async function pollWith(config: Record<string, unknown>, platform: "linux" | "darwin") {
    calls.length = 0;
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      probe: fakeProbe({ platform }),
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("a poll never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
    };
    await main(["poll"], deps);
    return calls.length;
  }

  test("a Linux HQ calls it once; darwin and a worker config never do", async () => {
    expect(await pollWith({}, "linux")).toBe(1);
    expect(await pollWith({}, "darwin")).toBe(0);
    expect(await pollWith({ hq: { host: "hq.net", user: "dev", key: "/k" } }, "linux")).toBe(0);
  });
});

describe("config memory_low_percent", () => {
  const load = (body: unknown) => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify(body));
    return loadConfig(path);
  };

  test("an integer from 1 to 80 loads and a missing key is 10", () => {
    for (const v of [1, 10, 80]) {
      const res = load({ memory_low_percent: v });
      expect(res.ok && res.value.memory_low_percent).toBe(v);
    }
    const none = load({});
    expect(none.ok && none.value.memory_low_percent).toBe(10);
  });

  test("0, 81, a fraction and a string are refused", () => {
    for (const v of [0, 81, 10.5, 12.5, "10"])
      expect(load({ memory_low_percent: v }).ok).toBe(false);
  });
});
