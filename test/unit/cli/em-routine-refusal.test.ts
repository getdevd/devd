import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { askCommandWith } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "55555555-5555-4555-8555-555555555555";
const TL = "11111111-1111-4111-8111-111111111111";
const ENG = "33333333-3333-4333-8333-333333333333";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "P",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { P: { repo: "/p" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const r of [
    row({ session_id: EM, name: "em", role: "em", card_id: null, project: null }),
    row({ session_id: TL, name: "tl:P", role: "tl", card_id: null, project: "P" }),
    row({}),
  ])
    opened.value.insertSession(r);
  opened.value.close();

  async function ask(session: string, to: string, cls: string | null) {
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const args = [
      to,
      to === "owner" ? "BLOCKED x" : "x",
      ...(cls === null ? [] : ["--class", cls]),
    ];
    const code = await askCommandWith(async () => {})(args, deps);
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const stored = s.value.maxMessageId();
    const to_addr = stored === 0 ? null : (s.value.getMessage(stored)?.to_addr ?? null);
    s.value.close();
    return { code, out, stored, to_addr };
  }
  return { ask };
}

const CASES: [string, string][] = [
  ["verify-reset", "devd verify --reset <card>"],
  ["review-cap-raise", "devd review raise-cap <card>"],
];

/** The sha256 of roles/tl.md with the Waiting for messages section. */
const TL_ROLE_SHA256 = "73a94045bc9d4060b7630ac5ca7be20fd2d91787710513888a44b39114a267f6";
const NOT_REFUSED = /the EM runs/;

describe("EM routine asks", () => {
  for (const [cls, command] of CASES) {
    for (const to of ["lead", "owner"]) {
      test(`the EM is refused ${cls} to ${to}`, async () => {
        const res = await rig().ask(EM, to, cls);
        expect(res.code).toBe(1);
        expect(res.out).toContain(command);
        expect(res.stored).toBe(0);
      });
      const callers: [string, string][] = [
        ["a TL", TL],
        ["an Engineer", ENG],
      ];
      for (const [who, id] of callers) {
        // The lead address is not routed yet, so a lead ask may fail the address check;
        // either way the EM-only refusal must not be what stops it.
        test(`${who} is not refused ${cls} to ${to} by this rule`, async () => {
          const res = await rig().ask(id, to, cls);
          expect(res.out).not.toMatch(NOT_REFUSED);
          if (to === "owner") expect(res.out).not.toContain(command);
        });
      }
    }
    test(`the EM may send ${cls} to a TL`, async () => {
      const res = await rig().ask(EM, "tl:P", cls);
      expect(res.code).toBe(0);
      expect(res.stored).toBe(1);
      expect(res.to_addr).toBe("tl:P");
    });
  }

  test("the EM may ask the lead a spec-cap-raise or a plain ask", async () => {
    for (const cls of ["spec-cap-raise", null]) {
      const res = await rig().ask(EM, "lead", cls);
      expect(res.out).not.toMatch(NOT_REFUSED);
    }
  });

  test("a TL may send verify-reset to the em", async () => {
    const res = await rig().ask(TL, "em", "verify-reset");
    expect(res.code).toBe(0);
    expect(res.stored).toBe(1);
    expect(res.to_addr).toBe("em");
  });
});

/** The sentences of a text that name `command`. */
const sentencesNaming = (text: string, command: string): string[] =>
  text
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .split(/(?<=\.)\s+/)
    .filter((s) => s.includes(command));

const runsIt = (text: string, command: string, subject: "TL" | "EM"): boolean =>
  sentencesNaming(text, command).some((s) =>
    new RegExp(`you run|the ${subject} runs`, "i").test(s),
  );

describe("routine actions in the role texts", () => {
  const tl = readFileSync(join(REPO_ROOT, "roles", "tl-reference.md"), "utf8");
  const em = readFileSync(join(REPO_ROOT, "roles", "em-reference.md"), "utf8");
  const served = (role: "tl" | "em") => {
    const prompt = writeRolePrompt(join(tempDir(), "roles"), role);
    return readFileSync(join(dirname(prompt), `${role}-reference.md`), "utf8");
  };

  test("the TL runs raise-cap, waive and resume itself", () => {
    const tlRole = readFileSync(join(REPO_ROOT, "roles", "tl.md"));
    expect(tlRole.length).toBeLessThanOrEqual(9300);
    // roles/tl.md is pinned by tl-role.test.ts; the TL sentences live in the reference doc.
    expect(new Bun.CryptoHasher("sha256").update(tlRole).digest("hex")).toBe(TL_ROLE_SHA256);
    for (const c of ["devd review raise-cap", "devd pmv waive", "devd resume"]) {
      expect(runsIt(tl, c, "TL")).toBe(true);
      expect(runsIt(served("tl"), c, "TL")).toBe(true);
    }
  });

  test("the EM runs verify reset and raise-cap itself", () => {
    for (const c of ["devd verify --reset", "devd review raise-cap"]) {
      expect(runsIt(em, c, "EM")).toBe(true);
      expect(runsIt(served("em"), c, "EM")).toBe(true);
    }
    expect(served("em")).toContain("Never ask the lead or the owner for it");
  });
});
