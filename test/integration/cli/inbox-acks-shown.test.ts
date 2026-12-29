import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b1";

test("devd inbox acks what it shows for the caller only; --peek leaves it open", async () => {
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
    const sessions: [string, string, string][] = [
      [A, "eng:a", "A-1"],
      [B, "eng:b", "B-1"],
    ];
    for (const [id, name, card] of sessions)
      s.insertSession({
        session_id: id,
        name,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
  });
  const send = (to: string, text: string) =>
    db((s) => s.addMessage({ kind: "session-tell", type: "message", from: "tl:p", to, text }));
  const [a1, a2, b1] = [
    send("eng:a", "for a one"),
    send("eng:a", "for a two"),
    send("eng:b", "for b"),
  ];
  const acked = () =>
    db((s) =>
      Object.fromEntries([a1, a2, b1].map((id) => [id, s.getMessage(id)?.acked_at ?? null])),
    );
  const run = async (as: string, ...args: string[]) => {
    let out = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: as },
      cwd: home,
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
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    const code = await main(args, deps);
    return { code, out };
  };

  const first = await run(A, "inbox");
  expect(first.code).toBe(0);
  expect(first.out).toContain("for a one");
  expect(first.out).toContain("for a two");
  expect(first.out).not.toContain("for b");
  const after = await acked();
  expect(after[a1]).not.toBeNull();
  expect(after[a2]).not.toBeNull();
  expect(after[b1]).toBeNull();

  expect((await run(A, "inbox")).out).not.toContain("for a");

  const peek = await run(B, "inbox", "--peek");
  expect(peek.out).toContain("for b");
  expect((await acked())[b1]).toBeNull();
});
