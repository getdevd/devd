/** `devd metrics messages --route-check`: each stored row checked against the table and its own fields. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { routeCheck } from "../../../src/cli/metrics-messages.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = Date.parse("2026-12-10T00:00:00Z");

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(START);
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  /** Writes a row by SQL, as an old or a faulty writer would: no table check runs. */
  const raw = (kind: string | null, to: string, extra: { quiet?: number; acked?: number } = {}) => {
    const db = new Database(path);
    db.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, message_kind, quiet, acked_at)
       VALUES ('message', 'devd', ?, 'raw', ?, ?, ?, ?)`,
      [to, clock.now(), kind, extra.quiet ?? null, extra.acked ?? null],
    );
    const row = z
      .object({ id: z.number() })
      .parse(db.query("SELECT MAX(id) AS id FROM messages").get());
    db.close();
    return row.id;
  };
  async function cli(args: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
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
      git: () => async () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
      readStdin: async () => "",
    };
    const code = await main(["metrics", "messages", ...args], deps);
    return { code, out, err };
  }
  return { store, clock, raw, cli };
}

describe("devd metrics messages --route-check", () => {
  test("rows the store wrote pass every check, and the total counts them", async () => {
    const w = world();
    w.store.addDevdMessage({
      kind: "engineer-ended-done",
      type: "message",
      from: "devd",
      to: "tl:p",
      text: "x",
    });
    w.store.addDevdMessage({
      kind: "engineer-ended-blocked",
      type: "message",
      from: "devd",
      to: "tl:p",
      text: "x",
    });
    w.store.addDevdMessage({
      kind: "tick-error-run",
      type: "message",
      from: "devd",
      to: "em",
      text: "x",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "owner",
      text: "x",
    });
    const res = await w.cli(["--route-check", "--since", "2026-12-09T00:00:00Z", "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out);
    expect(parsed.total).toBe(4);
    for (const ids of Object.values<number[]>(parsed.failed)) expect(ids).toEqual([]);
  });

  test("it names the rows that fail each check, from the stored fields alone", () => {
    const w = world();
    const none = w.raw(null, "em");
    const loudRecord = w.raw("engineer-ended-done", "tl:p");
    const lead = w.raw("engineer-ended-blocked", "ops");
    const parent = w.raw("tick-error-run", "tl:p");
    const chosen = w.raw("wait-ended", "eng:A-1");
    const fine = w.raw("engineer-ended-done", "tl:p", { quiet: 1, acked: 5 });
    const result = routeCheck(w.store, START - 1, START + 1);
    expect(result.total).toBe(6);
    expect(result.failed["has-kind"]).toEqual([none]);
    expect(result.failed["record-is-quiet"]).toEqual([loudRecord]);
    expect(result.failed["lead-kind-at-team-lead"]).toEqual([lead]);
    expect(result.failed["parent-kind-at-em-or-operator"]).toEqual([parent]);
    expect([chosen, fine].some((x) => Object.values(result.failed).flat().includes(x))).toBe(false);
  });

  test("the command fails when a row fails, and --until is optional", async () => {
    const w = world();
    w.raw("engineer-ended-done", "tl:p");
    const res = await w.cli(["--route-check", "--since", "2026-12-09T00:00:00Z"]);
    expect(res.code).toBe(1);
    expect(res.out).toContain("rows checked: 1");
    expect(res.out).toContain("record-is-quiet: 1 failed");
    expect((await w.cli(["--since", "2026-12-09T00:00:00Z"])).code).toBe(2);
  });
});
