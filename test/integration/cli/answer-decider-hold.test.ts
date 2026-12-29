import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { UNIT_MAX_MS } from "../../../src/tick/block-decider.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-0000000000a1";
const TL = "00000000-0000-4000-8000-0000000000b1";
const COS = "00000000-0000-4000-8000-0000000000c1";
const OP = "00000000-0000-4000-8000-0000000000d1";
const SECRET = "test-secret";

function scene() {
  const clock = new FakeClock(Date.UTC(2027, 0, 15, 12));
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  db((s) => {
    const rows: [string, string, "engineer" | "tl" | "em" | "operator", string | null][] = [
      [ENG, "eng:A-1", "engineer", "A-1"],
      [TL, "tl:p", "tl", null],
      [COS, "em", "em", null],
      [OP, "operator", "operator", null],
    ];
    for (const [id, name, role, card] of rows)
      s.insertSession({
        session_id: id,
        name,
        role,
        card_id: card,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
    for (const [id] of rows) s.setSessionSecretHash(id, hashSessionSecret(SECRET));
  });
  const run = async (as: string | null, ...args: string[]) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(as === null ? {} : { DEVD_SESSION_SECRET: SECRET, DEVD_SESSION_ID: as }),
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
      runner: () => {
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    const code = await main(args, deps);
    return { code, out, err };
  };
  const ask = (text: string) =>
    db((s) => s.addMessage({ kind: "session-ask", type: "ask", from: ENG, to: "tl:p", text }));
  const answers = (id: number) => db((s) => s.answerTo(id));
  const event = (data: Record<string, string | number>) =>
    db((s) => {
      s.appendEvent("block.decider", data);
    });
  return { clock, run, ask, answers, event };
}

test("a manager answer is refused while the decider holds the ask", async () => {
  const sc = scene();
  const id = sc.ask("Which count is right?");
  sc.event({ ask: id, state: "started" });
  for (const who of [TL, COS, OP]) {
    const r = await sc.run(who, "answer", String(id), "my answer");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("decided by the block decider now");
    expect(r.err).toContain("it goes to the manager when the decider does not settle it");
    expect(sc.answers(id)).toBeNull();
  }
  const owner = await sc.run(null, "answer", String(id), "owner says");
  expect(owner.code).toBe(0);
  expect(sc.answers(id)?.text).toBe("owner says");
});

test.each([
  [
    "done result",
    (sc: ReturnType<typeof scene>, id: number) => sc.event({ ask: id, state: "done" }),
  ],
  [
    "failed result",
    (sc: ReturnType<typeof scene>, id: number) => sc.event({ ask: id, state: "failed" }),
  ],
  [
    "time limit",
    (sc: ReturnType<typeof scene>) => {
      sc.clock.advance(UNIT_MAX_MS + 1);
    },
  ],
])("the manager answer is stored after the hold ends by a %s", async (_name, end) => {
  const sc = scene();
  const id = sc.ask("Which count is right?");
  sc.event({ ask: id, state: "started" });
  end(sc, id);
  const r = await sc.run(COS, "answer", String(id), "chief answer");
  expect(r.code).toBe(0);
  expect(sc.answers(id)?.text).toBe("chief answer");
});

test("devd inbox marks an ask that the decider holds, and only while it holds", async () => {
  const sc = scene();
  const held = sc.ask("Held ask");
  const free = sc.ask("Free ask");
  sc.event({ ask: held, state: "started" });
  const first = await sc.run(TL, "inbox", "--peek");
  const line = (out: string, text: string): string => {
    const found = out.split("\n").find((l) => l.includes(text));
    expect(found).toBeDefined();
    return found ?? "";
  };
  expect(line(first.out, "Held ask")).toContain("[decided by the block decider now]");
  expect(line(first.out, "Free ask")).not.toContain("decider");
  sc.event({ ask: held, state: "done" });
  const second = await sc.run(TL, "inbox", "--peek");
  expect(line(second.out, "Held ask")).not.toContain("decider");
  expect(free).toBeGreaterThan(held);
});
