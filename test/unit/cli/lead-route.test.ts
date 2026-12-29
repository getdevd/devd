import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const GR = "00000000-0000-4000-8000-0000000000b1";

const base: NewSession = {
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

function setup() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "MOX",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo: "/p" } },
    }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  store.insertSession({ ...base, session_id: GR, name: "groomer", role: "groomer", card_id: null });
  const unexpected = async (): Promise<never> => {
    throw new Error("no session is started");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  async function cli(argv: readonly string[], session?: string) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(session === undefined
          ? {}
          : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { store, cli };
}

afterEach(() => {
  // spies are restored by each test that makes one
});

const VERBS: ("ask" | "tell")[] = ["ask", "tell"];
const LONG = `BLOCKED ${"x".repeat(400)}`;

/** An EM tell to the owner or the lead must carry an owner kind; these cases test other rules. */
const OWNER_KIND = ["--kind", "owner-finding"];

describe("refused sends fail loudly", () => {
  // [name, to, text, extra args, sender, stderr part]
  const CASES: [string, string, string, string[], string, string][] = [
    ["untagged", "owner", "no tag here", ["--class", "goal"], EM, "BLOCKED, RELEASE or SUMMARY"],
    ["too-long", "owner", LONG, ["--class", "goal"], EM, "at most 400"],
    ["kind", "owner", "SUMMARY ok", ["--class", "goal", "--kind", "spec-pass"], EM, "--kind"],
    ["bare-id", "owner", "SUMMARY ok\nMOX-1\n", ["--class", "goal"], EM, "few words"],
    ["message-number", "owner", "SUMMARY see message 12", ["--class", "goal"], EM, "number"],
    ["no role or session", "nobody", "hello", [], EM, "send to em, tl"],
    ["empty text", "lead", "", [], EM, "nonempty text"],
    ["role", "lead", "x", [], TL, "only the EM may send to the lead"],
  ];
  for (const verb of VERBS) {
    test.each(CASES)(
      `${verb}: %s exits 1, names the fix and stores nothing`,
      async (reason, to, text, extra, sender, part) => {
        // A tell with a silent kind is now refused earlier, as not for the owner.
        if (verb === "tell" && reason === "kind") return;
        const t = setup();
        const before = t.store.maxMessageId();
        const args =
          verb === "tell"
            ? [...extra.filter((a) => a !== "--class" && a !== "goal"), ...OWNER_KIND]
            : extra;
        const res = await t.cli([verb, to, text, ...args], sender);
        expect(res.code).toBe(1);
        expect(res.err).toContain(`devd ${verb}: refused ${reason}`);
        expect(res.err).toContain(part);
        expect(t.store.maxMessageId()).toBe(before);
      },
    );
  }

  test("an ask to the owner with no class is refused as ask-class", async () => {
    const t = setup();
    const res = await t.cli(["ask", "owner", "BLOCKED q"], EM);
    expect(res.code).toBe(1);
    expect(res.err).toContain("refused ask-class: give --class");
    expect(t.store.maxMessageId()).toBe(0);
  });
});

describe("the lead route", () => {
  test("ask lead and tell lead store one tagged owner message and never call pushToOwner", async () => {
    const t = setup();
    const spy = spyOn(Store.prototype, "pushToOwner");
    try {
      const tags: ["ask" | "tell", string][] = [
        ["ask", "BLOCKED"],
        ["tell", "SUMMARY"],
      ];
      for (const [verb, tag] of tags) {
        const before = t.store.maxMessageId();
        const text = `untagged looking text for ${verb}`;
        const res = await t.cli([verb, "lead", text, ...(verb === "tell" ? OWNER_KIND : [])], EM);
        expect(res.code).toBe(0);
        const id = t.store.maxMessageId();
        expect(id).toBe(before + 1);
        const m = t.store.getMessage(id);
        expect(m?.to_addr).toBe("owner");
        expect(m?.from_addr).toBe(EM);
        expect(m?.type).toBe(verb === "ask" ? "ask" : "message");
        expect(m?.text.split("\n")[0]).toBe(tag);
        expect(m?.text).toBe(`${tag}\n${text}`);
        const routed = t.store.eventsOfKind("ask.routed").find((e) => e.data.message === id);
        expect(routed?.data.routed_from).toBe("em");
        expect(m).not.toHaveProperty("routed_from");
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("boundary whitespace of a lead text is kept", async () => {
    const t = setup();
    for (const verb of VERBS) {
      const text = "  padded text \n";
      expect(
        (await t.cli([verb, "lead", text, ...(verb === "tell" ? OWNER_KIND : [])], EM)).code,
      ).toBe(0);
      expect(t.store.getMessage(t.store.maxMessageId())?.text).toEndWith(`\n${text}`);
    }
  });

  test("the EM's owner answer is stored as a reply and shows against the ask", async () => {
    const t = setup();
    await t.cli(["ask", "lead", "may we spend?"], EM);
    const ask = t.store.maxMessageId();
    expect((await t.cli(["answer", String(ask), "yes"])).code).toBe(0);
    const reply = t.store.messagesOf([EM]).find((m) => m.reply_to === ask);
    expect(reply).toMatchObject({ from_addr: "owner", text: "yes" });
    const shown = await t.cli(["messages", "em"], EM);
    expect(shown.out).toContain(`re ${ask}`);
    expect(shown.out).toContain("yes");
  });

  const IDS: [string, string | undefined][] = [
    ["em", EM],
    ["tl", TL],
    ["engineer", ENG],
    ["groomer", GR],
    ["no session", undefined],
  ];
  for (const verb of VERBS) {
    test.each(IDS)(`${verb} lead as %s`, async (name, session) => {
      const t = setup();
      const res = await t.cli([verb, "lead", "x", ...(verb === "tell" ? OWNER_KIND : [])], session);
      if (name === "em") {
        expect(res.code).toBe(0);
        expect(t.store.maxMessageId()).toBe(1);
        return;
      }
      expect(res.code).toBe(1);
      expect(res.err).toContain("refused role");
      expect(res.err).not.toContain("nonempty");
      expect(t.store.maxMessageId()).toBe(0);
    });
  }
});

describe("regressions", () => {
  test("a TL's text to owner is refused; an EM tagged text passes; other sends pass", async () => {
    const t = setup();
    const tl = await t.cli(["ask", "owner", "no tag"], TL);
    expect(tl.code).toBe(1);
    expect(tl.out).toContain("escalate to the EM");
    for (const tag of ["BLOCKED", "RELEASE", "SUMMARY"]) {
      expect((await t.cli(["tell", "owner", `${tag} fine`, ...OWNER_KIND], EM)).code).toBe(0);
    }
    expect((await t.cli(["tell", "tl:p1", "hello"], EM)).code).toBe(0);
    expect((await t.cli(["ask", "em", "hello?"], TL)).code).toBe(0);
  });
});

describe("role text", () => {
  const read = (f: string) => readFileSync(join(REPO_ROOT, "roles", f), "utf8");
  test("the EM uses ask lead; the TL routes through the EM and never names ask lead", () => {
    expect(read("em-reference.md")).toContain("`devd ask lead");
    const tl = `${read("tl.md")}\n${read("tl-reference.md")}\n${read("autonomy.md")}`;
    expect(tl).toContain("devd ask em");
    expect(tl).not.toContain("devd ask lead");
  });
});
