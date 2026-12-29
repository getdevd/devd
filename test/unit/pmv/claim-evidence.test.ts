import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { proofCommand } from "../../../src/cli/proof-record.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { ProofRow } from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as satisfied from "../../../src/sessions/satisfied.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran, SequencedTransport } from "../../helpers/fake-transport.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const COMMIT = "a".repeat(40);
const VERIFIER = "ver-1";
const SECRET = "test-secret";
const IS_VERIFIER: true = true;
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\nC3 | kind: post-merge | assert: Main.\n";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard({
    card_id: CARD,
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 1,
    commit: COMMIT,
    repos: [],
  });
  store.recordLanding(CARD, COMMIT);
  store.appendEvent("verify.started", {
    card: "A-1",
    commit: COMMIT,
    round: 1,
    seq: 1,
    session: VERIFIER,
  });
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 1,
  });
  const session = (role: "engineer" | "tl", id: string) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : id === VERIFIER ? "ver:A-1" : "eng:A-1",
      role,
      card_id: role === "tl" ? null : "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
      ...(id === VERIFIER ? { verifier: IS_VERIFIER } : {}),
    });
  try {
    session("engineer", VERIFIER);
  } catch {
    // A base without verifier sessions refuses the row: the tests then fail by assertion.
  }
  // A report comes from the verifier session unless the call names another caller.
  const run = async (
    argv: readonly string[],
    given: Record<string, string> = {},
    stdin = "",
    transport?: CliDeps["transport"],
  ) => {
    const env =
      argv[1] === "report" || argv[1] === "report-stdin"
        ? { DEVD_SESSION_ID: VERIFIER, DEVD_SESSION_SECRET: SECRET, ...given }
        : given;
    let out = "";
    let err = "";
    const { factory } = fakeFactory({});
    const deps: CliDeps = {
      clock,
      transport,
      env: { HOME: home, ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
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
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  };
  const file = (entries: unknown) => {
    const path = join(home, "verdict.json");
    writeFileSync(path, JSON.stringify({ criteria: entries }));
    return path;
  };
  return { store, session, run, file, home };
}

const VALUE = "pw-1a2b3c4d5e6f";
const good = (n: number) => ({
  n,
  verdict: "PASS",
  evidence: "saw it",
  command: "curl -s http://x/health",
  output: "ok",
});
const refusedReport = async (t: ReturnType<typeof setup>, entries: unknown[]) => {
  const res = await t.run(["pmv", "report", "--card", "A-1", "--file", t.file(entries)]);
  return res;
};

describe("a PASS in a verifier report carries its command and output", () => {
  const broken: [string, Record<string, unknown>, string][] = [
    ["no command", { command: undefined }, "command"],
    ["no output", { output: undefined }, "output"],
    ["an empty command", { command: "" }, "command"],
    ["a command of white space", { command: "  \n" }, "command"],
    ["an output of white space", { output: " \t\n" }, "output"],
    ["an empty output", { output: "" }, "output"],
  ];
  for (const [name, patch, field] of broken) {
    test(`a PASS with ${name} is refused with the criterion and field, and stores nothing`, async () => {
      const t = setup();
      const res = await refusedReport(t, [{ ...good(2), ...patch }, good(3)]);
      expect(res.code).toBe(2);
      expect(res.err).toContain("criterion 2");
      expect(res.err).toContain(`"${field}"`);
      expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    });
  }

  test("a PASS with both is stored with both texts; FAIL and CANNOT_JUDGE need neither", async () => {
    const t = setup();
    const res = await refusedReport(t, [good(2), { n: 3, verdict: "FAIL", evidence: "500" }]);
    expect(res.code).toBe(1);
    const stored = t.store.getPmvVerdict("A-1", COMMIT);
    expect(stored?.criteria).toContain("curl -s http://x/health");
    const entries = JSON.parse(stored?.criteria ?? "[]");
    expect(entries[0]).toMatchObject({ command: "curl -s http://x/health", output: "ok" });
  });

  test("a secret of the session is replaced in the stored output and a long output keeps its last 8000", async () => {
    const t = setup();
    const long = `${"a".repeat(1000)}${"b".repeat(8000)}`;
    const res = await t.run(
      [
        "pmv",
        "report",
        "--card",
        "A-1",
        "--file",
        t.file([
          { ...good(2), output: `token ${VALUE}` },
          { ...good(3), output: long },
        ]),
      ],
      { SHOP_PW: VALUE, DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW" },
    );
    expect(res.code).toBe(0);
    const entries = JSON.parse(t.store.getPmvVerdict("A-1", COMMIT)?.criteria ?? "[]");
    expect(entries[0].output).toBe("token SHOP_PW");
    expect(entries[1].output).toBe(
      `[output cut: first 1000 characters left out]\n${"b".repeat(8000)}`,
    );
  });

  test("a worker removes its session's secrets from the report before it goes to HQ", async () => {
    const t = setup();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "m", hq: { host: "hq", user: "worker", key: "/worker-key" } }),
    );
    const transport = new SequencedTransport([ran(0, "2. PASS\n3. PASS\nPASS\n")]);
    const entries = [
      { ...good(2), output: `token ${VALUE}` },
      { ...good(3), command: `curl -H ${VALUE}` },
    ];
    const res = await t.run(
      ["pmv", "report", "--card", "A-1", "--file", t.file(entries)],
      { SHOP_PW: VALUE, DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW" },
      "",
      transport,
    );
    expect(res.code).toBe(0);
    const sent = String(transport.calls[0]?.opts.stdin);
    expect(sent).not.toContain(VALUE);
    expect(sent).toContain("token SHOP_PW");
  });

  test("a verdict stored before the change, with no command or output, is read as before", () => {
    const t = setup();
    t.store.recordPmvVerdict(
      {
        card_id: CARD,
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 2, verdict: "PASS", evidence: "old" }]),
      },
      {
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
      1,
      VERIFIER,
    );
    expect(t.store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("PASS");
  });
});

describe("devd proof record needs a command and an output for a PASS", () => {
  function proofSetup(env: Record<string, string> = {}) {
    const home = tempDir();
    const devd = join(home, ".devd");
    mkdirSync(devd);
    const repo = join(home, "repo");
    mkdirSync(repo);
    writeFileSync(
      join(devd, "config.json"),
      JSON.stringify({ claude_model: "m", projects: { p: { repo } } }),
    );
    const clock = new FakeClock(5_000);
    const opened = Store.open(join(devd, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    let err = "";
    const deps: CliDeps = {
      env: { HOME: home, ...env },
      cwd: repo,
      clock,
      out: () => {},
      err: (t) => {
        err += t;
      },
      exec: async () => {
        throw new Error("unexpected exec");
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("unexpected reviewer");
      },
      runner: () => new StubRunner(),
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" }),
      verifyResults: storedVerifyResults,
      readStdin: async () => "",
    };
    const record = (...extra: string[]) =>
      proofCommand(
        ["record", "--card", "A-1", "--criterion", "1", "--evidence", "e", ...extra],
        deps,
      );
    return { record, store: opened.value, repo, err: () => err };
  }

  test("a PASS without a command, or without an output, exits 2 and stores nothing", async () => {
    const t = proofSetup();
    writeFileSync(join(t.repo, "empty.txt"), "  \n");
    writeFileSync(join(t.repo, "out.txt"), "printed");
    const cases: string[][] = [
      ["--output", "o"],
      ["--command", "c"],
      ["--command", "", "--output", "o"],
      ["--command", "  ", "--output", "o"],
      ["--command", "c", "--output", " \n"],
      ["--command", "c", "--output-file", "empty.txt"],
      ["--command", "c", "--output-file", "missing.txt"],
    ];
    for (const extra of cases) {
      expect(await t.record("--verdict", "PASS", ...extra)).toBe(2);
    }
    expect(t.store.cardProofs("A-1")).toEqual([]);
  });

  test("a PASS with both stores both; an output file counts; a FAIL needs neither", async () => {
    const t = proofSetup({ SHOP_PW: VALUE, DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW" });
    writeFileSync(join(t.repo, "out.txt"), `printed ${VALUE}`);
    expect(
      await t.record("--verdict", "PASS", "--command", "bun x", "--output-file", "out.txt"),
    ).toBe(0);
    expect(t.store.cardProofs("A-1")[0]).toMatchObject({
      command: "bun x",
      output: "printed SHOP_PW",
    });
    expect(await t.record("--verdict", "FAIL")).toBe(0);
  });
});

describe("devd done --already-satisfied counts a PASS proof only with a command and an output", () => {
  const head = "c".repeat(40);
  const proof = (over: Partial<ProofRow>): ProofRow => ({
    card: "A-1",
    criterion: 4,
    verdict: "PASS",
    commit: head,
    evidence: "ran it",
    at: 1,
    ...over,
  });
  test("a proof with no output is refused and names its criterion; one with both holds", () => {
    // On a base that does not export it this fails by assertion, not by an import error.
    expect(typeof satisfied.proofRefusal).toBe("function");
    const { proofRefusal } = satisfied;
    expect(proofRefusal(4, proof({ command: "c" }), head, null)).toContain("criterion 4");
    expect(proofRefusal(4, proof({ output: "o" }), head, null)).toContain("criterion 4");
    expect(proofRefusal(4, proof({}), head, null)).toContain("criterion 4");
    expect(proofRefusal(4, proof({ command: "c", output: "o" }), head, null)).toBeNull();
  });
});
