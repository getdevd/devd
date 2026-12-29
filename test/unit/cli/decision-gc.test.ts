/** Decisions that end, replace each other and reach the running sessions as messages. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { parseDecisionLine } from "../../../src/core/decisions.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.parse("2026-10-20T09:00:00Z");
const EM = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };

const idOf = (text: string, n = 0) =>
  `d-${createHash("sha256").update(`${NOW}\n${text}\n${n}`).digest("hex").slice(0, 8)}`;

const line = (text: string, id: string, extra = "") =>
  `- ${text} (decision ${id}, added 2026-10-01${extra})`;

/** A devd home with a store: a running TL of p1, a gone TL of p2, and no TL of p3. */
function setup() {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "decisions.md");
  const archive = join(dir, "decisions-archive.md");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tl = (project: string, status: "running" | "gone") =>
    store.insertSession({
      session_id: `tl-${project}`,
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status,
      started_at: 0,
    });
  tl("p1", "running");
  tl("p2", "gone");
  store.close();
  async function run(args: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...EM },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(["decision", ...args], deps);
    return { code, out, err };
  }
  /** Each message devd sent, as `<to> <text>`, in order. */
  function messages(): string[] {
    const s = Store.open(join(dir, "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value
        .messagesOf(["devd"])
        .filter((m) => m.from_addr === "devd")
        .map((m) => `${m.to_addr} ${m.text}`);
    } finally {
      s.value.close();
    }
  }
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  return { home, dir, path, archive, run, messages, read };
}

describe("the shared tag parser", () => {
  test("reads both tag forms", () => {
    expect(parseDecisionLine(line("Cap is 3.", "d-aaaaaaaa"))).toEqual({
      text: "Cap is 3.",
      id: "d-aaaaaaaa",
      added: "2026-10-01",
      scope: null,
      until: null,
    });
    expect(
      parseDecisionLine(line("Test for 24 h.", "d-bbbbbbbb", ", until 2026-10-02T09:00:00Z")),
    ).toEqual({
      text: "Test for 24 h.",
      id: "d-bbbbbbbb",
      added: "2026-10-01",
      scope: null,
      until: "2026-10-02T09:00:00Z",
    });
    expect(parseDecisionLine("- Hand written.")).toBeNull();
    expect(parseDecisionLine("- Keep (decision d-bbbbbbbb, added 2026-10-01) here.")).toBeNull();
  });

  test("devd decision remove removes a decision with an until tag", async () => {
    const t = setup();
    const keep = `${line("Keep.", "d-11111111")}\n`;
    const timed = line("Timed.", "d-22222222", ", until 2026-12-01T00:00:00Z");
    writeFileSync(t.path, `${keep}${timed}\n`);
    expect(await t.run(["remove", "d-22222222"])).toEqual({
      code: 0,
      out: "removed d-22222222: Timed.\n",
      err: "",
    });
    expect(t.read(t.path)).toBe(keep);
  });
});

describe("devd decision add --until and the flag check", () => {
  test("--until 24h at a fixed clock writes the time 24 h later", async () => {
    const t = setup();
    const r = await t.run(["add", "T", "--until", "24h"]);
    expect(r.code).toBe(0);
    expect(t.read(t.path)).toBe(
      `- T (decision ${idOf("T")}, added 2026-10-20, until 2026-10-21T09:00:00Z)\n`,
    );
  });

  test("--until 3d and --until 2026-12-01", async () => {
    const t = setup();
    expect((await t.run(["add", "A", "--until", "3d"])).code).toBe(0);
    expect((await t.run(["add", "--until", "2026-12-01", "B"])).code).toBe(0);
    expect(t.read(t.path)).toBe(
      `- A (decision ${idOf("A")}, added 2026-10-20, until 2026-10-23T09:00:00Z)\n` +
        `- B (decision ${idOf("B")}, added 2026-10-20, until 2026-12-01T00:00:00Z)\n`,
    );
  });

  test("a malformed or past --until exits 2 with the file unchanged", async () => {
    const t = setup();
    writeFileSync(t.path, "hand\n");
    for (const v of ["24", "0h", "1w", "2026-02-30", "2026-1-01", "tomorrow", "2026-10-19", ""]) {
      const r = await t.run(["add", "T", "--until", v]);
      expect(r.code).toBe(2);
      expect(r.err.startsWith("devd decision: usage:")).toBe(true);
    }
    expect((await t.run(["add", "T", "--until"])).code).toBe(2);
    expect(t.read(t.path)).toBe("hand\n");
    expect(t.messages()).toEqual([]);
  });

  test("devd decision add --help and add -x exit 2 with the file unchanged", async () => {
    const t = setup();
    writeFileSync(t.path, "hand\n");
    for (const args of [
      ["add", "--help"],
      ["add", "-x"],
      ["add", " -x"],
      ["add", "T", "-x"],
    ]) {
      const r = await t.run(args);
      expect(r.code).toBe(2);
      expect(r.err.startsWith("devd decision: usage:")).toBe(true);
    }
    expect(t.read(t.path)).toBe("hand\n");
    expect(t.read(t.archive)).toBeNull();
    expect(t.messages()).toEqual([]);
  });
});

describe("devd decision add --replaces", () => {
  test("removes both, adds T in one write, archives both and tells em and the running TL", async () => {
    const t = setup();
    const one = line("One.", "d-11111111");
    const two = line("Two.", "d-22222222", ", until 2026-12-01T00:00:00Z");
    const keep = line("Keep.", "d-33333333");
    writeFileSync(t.path, `# Owner decisions\n${one}\n${keep}\n${two}\n`);
    const r = await t.run(["add", "T", "--replaces", "d-11111111", "--replaces", "d-22222222"]);
    const id = idOf("T");
    expect(r).toEqual({
      code: 0,
      out: `removed d-11111111: One.\nremoved d-22222222: Two.\nadded ${id}: T\n`,
      err: "",
    });
    expect(t.read(t.path)).toBe(
      `# Owner decisions\n${keep}\n- T (decision ${id}, added 2026-10-20)\n`,
    );
    expect(t.read(t.archive)).toBe(
      `${one} removed 2026-10-20T09:00:00Z (replaced by ${id})\n` +
        `${two} removed 2026-10-20T09:00:00Z (replaced by ${id})\n`,
    );
    const removed = (rid: string, text: string) =>
      `decision removed ${rid} (replaced by ${id}): ${text}`;
    expect(t.messages()).toEqual([
      `em ${removed("d-11111111", "One.")}`,
      `tl:p1 ${removed("d-11111111", "One.")}`,
      `em ${removed("d-22222222", "Two.")}`,
      `tl:p1 ${removed("d-22222222", "Two.")}`,
      `em decision added ${id}: T`,
      `tl:p1 decision added ${id}: T`,
    ]);
  });

  test("one id not in the file: exit 2, and file, archive and messages unchanged", async () => {
    const t = setup();
    const text = `${line("One.", "d-11111111")}\n`;
    writeFileSync(t.path, text);
    writeFileSync(t.archive, "old archive\n");
    const r = await t.run(["add", "T", "--replaces", "d-11111111", "--replaces", "d-99999999"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`no decision d-99999999 in ${t.path}`);
    expect(t.read(t.path)).toBe(text);
    expect(t.read(t.archive)).toBe("old archive\n");
    expect(t.messages()).toEqual([]);
  });
});

describe("a failed archive write keeps decisions.md and sends nothing", () => {
  test("remove: exit 1, the file keeps the line, no message", async () => {
    const t = setup();
    const text = `${line("Cap is 3.", "d-aaaaaaaa")}\n`;
    writeFileSync(t.path, text);
    mkdirSync(t.archive); // An append to a directory fails.
    const r = await t.run(["remove", "d-aaaaaaaa"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot write the archive");
    expect(t.read(t.path)).toBe(text);
    expect(t.messages()).toEqual([]);
  });

  test("--replaces: exit 1, the file keeps both lines and gets no new one, no message", async () => {
    const t = setup();
    const text = `${line("One.", "d-11111111")}\n${line("Two.", "d-22222222")}\n`;
    writeFileSync(t.path, text);
    mkdirSync(t.archive);
    const r = await t.run(["add", "T", "--replaces", "d-11111111", "--replaces", "d-22222222"]);
    expect(r.code).toBe(1);
    expect(t.read(t.path)).toBe(text);
    expect(t.messages()).toEqual([]);
  });
});

describe("devd decision add and remove send the change messages", () => {
  test("an add tells em and the running TL, and none to a project with no running TL", async () => {
    const t = setup();
    expect((await t.run(["add", "Deploy on weekdays."])).code).toBe(0);
    const id = idOf("Deploy on weekdays.");
    expect(t.messages()).toEqual([
      `em decision added ${id}: Deploy on weekdays.`,
      `tl:p1 decision added ${id}: Deploy on weekdays.`,
    ]);
    expect(t.read(t.archive)).toBeNull();
  });

  test("a remove is archived with remove and told to em and the running TL", async () => {
    const t = setup();
    const gone = line("Cap is 3.", "d-aaaaaaaa");
    writeFileSync(t.path, `${gone}\n`);
    expect((await t.run(["remove", "d-aaaaaaaa"])).code).toBe(0);
    expect(t.read(t.path)).toBe("");
    expect(t.read(t.archive)).toBe(`${gone} removed 2026-10-20T09:00:00Z (remove)\n`);
    expect(t.messages()).toEqual([
      "em decision removed d-aaaaaaaa (remove): Cap is 3.",
      "tl:p1 decision removed d-aaaaaaaa (remove): Cap is 3.",
    ]);
  });

  test("with no store, an add creates none and still succeeds", async () => {
    const t = setup();
    rmSync(join(t.dir, "devd.db"));
    const r = await t.run(["add", "Deploy on weekdays."]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(existsSync(join(t.dir, "devd.db"))).toBe(false);
  });

  test("a refused remove sends nothing", async () => {
    const t = setup();
    writeFileSync(t.path, "hand\n");
    expect((await t.run(["remove", "d-aaaaaaaa"])).code).toBe(1);
    expect(t.messages()).toEqual([]);
    expect(t.read(t.archive)).toBeNull();
  });
});
