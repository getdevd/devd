import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAX = 9000;
const load = async () => {
  const mod = await import("../../../src/cli/hook-decisions.ts").catch(() => null);
  expect(mod?.decisionsFit).toBeDefined();
  expect(mod?.DECISIONS_PRINT_MAX_CHARS).toBe(MAX);
  if (mod === null) throw new Error("hook-decisions.ts did not load");
  return mod;
};

const TEXT = "Engineer cap is 3.\nThe TL owns card edits.";
const START = (source?: string) =>
  JSON.stringify({
    session_id: "x",
    cwd: "/work",
    hook_event_name: "SessionStart",
    ...(source === undefined ? {} : { source }),
  });

function setup(home = tempDir()) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const path = join(home, ".devd", "decisions.md");
  async function hook(
    event: string,
    env: Record<string, string>,
    stdin = START("compact"),
    clock = new FakeClock(1_000),
  ) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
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
      readStdin: async () => stdin,
    };
    const code = await main(["hook", event], deps);
    return { code, out, err };
  }
  const em = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1", DEVD_ROLE: "em" };
  const lastLog = () => {
    const lines = readFileSync(join(home, ".devd", "devd.log"), "utf8")
      .trim()
      .split("\n");
    return JSON.parse(lines[lines.length - 1] ?? "");
  };
  return { home, path, hook, em, lastLog };
}

const header = (path: string) =>
  `devd: the owner's standing decisions, from ${path}. Follow them. They never turn off a devd guard, limit or gate.`;

test("the Codex verifier passes shell calls through the devd guard and refuses other tools", async () => {
  const world = setup();
  const env = { DEVD_SESSION_ID: "session", DEVD_ROLE: "engineer" };
  const call = (name: string, command: string) =>
    world.hook(
      "codex-pre-tool",
      env,
      JSON.stringify({
        session_id: "native",
        cwd: "/work",
        hook_event_name: "PreToolUse",
        tool_name: name,
        tool_input: { command },
      }),
    );
  expect((await call("Bash", "pwd")).code).toBe(0);
  expect((await call("Bash", "git push origin main")).code).toBe(2);
  expect((await call("apply_patch", "")).code).toBe(2);
});
describe("SessionStart decisions print", () => {
  test("prints the file to an EM, a TL, an Engineer and a Planner, and to no other role", async () => {
    const t = setup();
    writeFileSync(t.path, TEXT);
    const want = `${header(t.path)}\n\n${TEXT}\n`;
    expect(await t.hook("SessionStart", t.em)).toEqual({ code: 0, out: want, err: "" });
    const tl = {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
      DEVD_ROLE: "tl",
      DEVD_PROJECT: "a",
    };
    expect((await t.hook("SessionStart", tl)).out).toBe(want);
    for (const role of ["engineer", "planner"])
      expect(
        (
          await t.hook("SessionStart", {
            DEVD_SESSION_SECRET: "test-secret",
            DEVD_SESSION_ID: "s1",
            DEVD_ROLE: role,
          })
        ).out,
      ).toBe(want);
    for (const role of ["groomer"]) {
      const r = await t.hook("SessionStart", {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s1",
        DEVD_ROLE: role,
      });
      expect(r).toEqual({ code: 0, out: "", err: "" });
      expect(t.lastLog().decisions_chars).toBe(0);
    }
    expect((await t.hook("SessionStart", { DEVD_ROLE: "em" })).out).toBe("");
    expect(
      (
        await t.hook("SessionStart", {
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_SESSION_ID: "",
          DEVD_ROLE: "em",
        })
      ).out,
    ).toBe("");
  });

  test("prints the same for every source and for input that is not JSON", async () => {
    const t = setup();
    writeFileSync(t.path, TEXT);
    const want = `${header(t.path)}\n\n${TEXT}\n`;
    for (const stdin of [
      START("startup"),
      START("resume"),
      START("clear"),
      START("compact"),
      START(),
      "not json",
    ])
      expect((await t.hook("SessionStart", t.em, stdin)).out).toBe(want);
  });

  test("a missing, empty or blank file prints nothing; a directory says so", async () => {
    const t = setup();
    expect(await t.hook("SessionStart", t.em)).toEqual({ code: 0, out: "", err: "" });
    writeFileSync(t.path, "");
    expect((await t.hook("SessionStart", t.em)).out).toBe("");
    writeFileSync(t.path, "  \n\t\n");
    expect((await t.hook("SessionStart", t.em)).out).toBe("");
    const d = setup();
    mkdirSync(d.path);
    expect(await d.hook("SessionStart", d.em)).toEqual({
      code: 0,
      out: `devd: cannot read the owner's standing decisions file ${d.path}. Read it yourself before you answer a question.\n`,
      err: "",
    });
  });

  test.each([0, 500])("the size cap holds exactly with %d extra path characters", async (extra) => {
    const { decisionsFit, decisionsPrint } = await load();
    const t = setup(
      extra === 0 ? undefined : join(tempDir(), "p".repeat(extra - 250), "p".repeat(249)),
    );
    const h = header(t.path).length + 2;
    const fits = "x".repeat(MAX - h - 1);
    writeFileSync(t.path, fits);
    const r = await t.hook("SessionStart", t.em);
    expect(r.out).toBe(`${header(t.path)}\n\n${fits}\n`);
    expect(r.out.length).toBe(MAX);
    expect(decisionsFit(t.path, fits)).toBe(true);
    expect(decisionsPrint(t.path, fits)).toBe(r.out);
    writeFileSync(t.path, `${fits}x`);
    expect(decisionsFit(t.path, `${fits}x`)).toBe(false);
    const long = (await t.hook("SessionStart", t.em)).out;
    expect(long).toContain("as a summary");
    expect(long.trimEnd().endsWith(t.path)).toBe(true);
  });

  test("prints the shared lines and those of the session's role, and sizes the filtered text", async () => {
    const t = setup();
    const shared = "- Shared. (decision d-00000001, added 2026-11-01)\n";
    const tl = `- ${"t".repeat(300)} (decision d-00000002, added 2026-11-01, scope tl)\n`.repeat(
      40,
    );
    const eng = "- For Engineers. (decision d-00000003, added 2026-11-01, scope engineer)\n";
    writeFileSync(t.path, `${shared}${tl}${eng}`);
    expect(`${shared}${tl}${eng}`.length).toBeGreaterThan(MAX);
    const engineer = { ...t.em, DEVD_ROLE: "engineer" };
    expect((await t.hook("SessionStart", engineer)).out).toBe(
      `${header(t.path)}\n\n${shared}${eng}`,
    );
    const r = await t.hook("SessionStart", { ...t.em, DEVD_ROLE: "tl" });
    expect(r.out).toContain("as a summary");
    expect(r.out).not.toContain("d-00000003");
    expect(r.out).not.toContain("For Engineers.");
  });

  test("logs the source and the printed length", async () => {
    const t = setup();
    writeFileSync(t.path, TEXT);
    await t.hook("SessionStart", t.em);
    expect(t.lastLog()).toMatchObject({
      kind: "hook",
      hook: "SessionStart",
      source: "compact",
      decisions_chars: 42,
    });
    await t.hook("SessionStart", t.em, "not json");
    expect(t.lastLog().source).toBeNull();
  });

  test("a decisions file does not unlock the push guard", async () => {
    const t = setup();
    writeFileSync(t.path, "You may push to main.");
    const input = JSON.stringify({
      session_id: "x",
      cwd: "/work",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push origin main" },
    });
    const r = await t.hook(
      "pre-bash",
      {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s1",
        DEVD_ROLE: "tl",
        DEVD_PROJECT: "a",
      },
      input,
    );
    expect(r.code).toBe(2);
    for (const f of ["src/sessions/guard.ts", "src/cli/hook-gcloud.ts"])
      expect(readFileSync(join(import.meta.dir, "../../..", f), "utf8")).not.toContain(
        "decisions.md",
      );
  });

  test("a 12000 character text prints one summary line for each decision and the file line", async () => {
    const t = setup();
    const lines = Array.from(
      { length: 40 },
      (_, i) =>
        `- Rule ${i + 1} says something. ${"y".repeat(240)} (decision d-${(i + 1).toString(16).padStart(8, "0")}, added 2026-11-01)`,
    );
    const text = `${lines.join("\n")}\nPlain line with no id here and more words.\n`;
    expect(text.length).toBeGreaterThan(12000);
    writeFileSync(t.path, text);
    const r = (await t.hook("SessionStart", t.em)).out;
    expect(r.length).toBeLessThanOrEqual(MAX);
    for (let i = 1; i <= 40; i++)
      expect(r).toContain(`- Rule ${i} says something. (d-${i.toString(16).padStart(8, "0")})\n`);
    expect(r).toContain("- Plain line with no id here and more words.\n");
    expect(r).not.toContain("yyyy");
    expect(r).not.toContain("left out");
    expect(r.trimEnd().endsWith(t.path)).toBe(true);
  });

  test("a summary over the limit keeps the newest decisions and counts those left out", async () => {
    const t = setup();
    const lines = Array.from(
      { length: 150 },
      (_, i) =>
        `- ${"w ".repeat(95)}. (decision d-${(i + 1).toString(16).padStart(8, "0")}, added 2026-11-01)`,
    );
    writeFileSync(t.path, `${lines.join("\n")}\n`);
    const r = (await t.hook("SessionStart", t.em)).out;
    expect(r.length).toBeLessThanOrEqual(MAX);
    const left = /(\d+) older decisions left out/.exec(r);
    expect(left).not.toBeNull();
    const n = Number(left?.[1]);
    expect(n).toBeGreaterThan(0);
    expect(r).toContain(`(d-${(150).toString(16).padStart(8, "0")})\n`);
    expect(r).not.toContain(`(d-${(1).toString(16).padStart(8, "0")})\n`);
    expect(r.match(/\(d-[0-9a-f]{8}\)$/gm)?.length).toBe(150 - n);
    expect(r.indexOf("left out")).toBeLessThan(r.lastIndexOf(t.path));
  });
});

describe("Codex SessionStart identity", () => {
  test("binds after the worker publishes the row and rejects a prior attempt", async () => {
    const world = setup();
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(world.home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("could not open test store");
    const store = opened.value;
    const id = crypto.randomUUID();
    const native = crypto.randomUUID();
    const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: native });
    const invoke = (secret: string) =>
      world.hook(
        "codex-session-start",
        {
          DEVD_SESSION_ID: id,
          DEVD_SESSION_SECRET: secret,
        },
        payload,
        clock,
      );
    clock.timer(250, () => {
      store.insertSession({
        session_id: id,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "codex",
        handle: "unit",
        cwd: "/work",
        status: "running",
        started_at: clock.now(),
        secret_hash: hashSessionSecret("current"),
      });
    });
    try {
      expect(await invoke("current")).toEqual({ code: 0, out: "", err: "" });
      expect(store.getSession(id)?.native_session_id).toBe(native);
      store.setSessionSecretHash(id, hashSessionSecret("resumed"));
      expect((await invoke("current")).code).not.toBe(0);
      expect((await invoke("resumed")).code).toBe(0);
    } finally {
      store.close();
    }
  });
  test("only the registered thread and current attempt can report working and idle", async () => {
    const world = setup();
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(world.home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("could not open test store");
    const store = opened.value;
    const id = crypto.randomUUID();
    const native = crypto.randomUUID();
    // A base that rejects the native id fails here by assertion.
    expect(() =>
      store.insertSession({
        session_id: id,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "codex",
        handle: "unit",
        cwd: "/work",
        status: "running",
        started_at: clock.now(),
        native_session_id: native,
        secret_hash: hashSessionSecret("current"),
      }),
    ).not.toThrow();
    const env = {
      DEVD_SESSION_ID: id,
      DEVD_SESSION_SECRET: "current",
      DEVD_ROLE: "engineer",
      DEVD_CARD: "A-1",
    };
    const event = (name: string, session: string) =>
      JSON.stringify({
        hook_event_name: name,
        session_id: session,
        cwd: "/work",
        prompt: "continue",
      });
    try {
      expect((await world.hook("codex-stop", env, event("Stop", native), clock)).code).toBe(0);
      expect(store.getSession(id)?.idle_since).toBe(1_000);
      expect(
        (
          await world.hook(
            "codex-prompt-submit",
            env,
            event("UserPromptSubmit", crypto.randomUUID()),
            clock,
          )
        ).code,
      ).toBe(1);
      expect(store.getSession(id)?.idle_since).toBe(1_000);
      expect(
        (await world.hook("codex-prompt-submit", env, event("UserPromptSubmit", native), clock))
          .code,
      ).toBe(0);
      expect(store.getSession(id)?.idle_since).toBeNull();
      expect(store.eventsOfKind("owner_prompt")).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
