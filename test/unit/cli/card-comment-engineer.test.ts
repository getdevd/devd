import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-comment-key";
const CONNECTIONS = {
  c: {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "DEVD_TEST_LINEAR_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const PROJECTS = { p: { repo: "/r", connection: "c" } };
const HQ_SSH = { host: "hq.net", user: "dev", key: "/keys/id" };
const TEXT = "Timing: verify took 40 s. Next: ship.";
const HQ_MS = 1;
/** The secret a fixture session holds; HQ stores only its hash. */
const secretOf = (sid: string) => `secret-of-${sid}`;
const NOT_RUN = () => {
  throw new Error("not used");
};

type Fault = "unreachable" | "forward" | "tracker" | null;

/** HQ: a home with the key only in its key file, one store, one fake tracker. */
function hqWorld(fault: Fault, keyFileAt?: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = keyFileAt ?? join(home, "linear.key");
  if (keyFileAt === undefined) writeFileSync(keyFile, `${KEY}\n`);
  const dbPath = fault === "unreachable" ? join(keyFile, "no", "devd.db") : undefined;
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: CONNECTIONS,
      projects: PROJECTS,
      linear: { key_file: keyFile },
      ...(dbPath === undefined ? {} : { db_path: dbPath }),
    }),
  );
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!store.ok) throw new Error(store.error.kind);
  const sessions: [string, "engineer" | "tl", string | null][] = [
    ["eng-1", "engineer", "A-1"],
    ["eng-2", "engineer", "A-2"],
    ["tl-1", "tl", null],
  ];
  for (const [session_id, role, card_id] of sessions) {
    store.value.insertSession({
      session_id,
      name: role === "tl" ? "tl:p" : `eng:${card_id}`,
      role,
      card_id,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: session_id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secretOf(session_id)),
    });
  }
  store.value.close();
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Progress");
  fake.put("A-2", "In Progress");
  if (fault === "tracker") {
    fake.failOps.add("comment");
    fake.failOnlyWith = { kind: "request-failed", detail: `rejected, key ${KEY}` };
  }
  const { factory } = fakeFactory({ c: fake });
  async function cli(argv: readonly string[], env: Record<string, string>) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: NOT_RUN,
      verifyResults: storedVerifyResults,
      runner: NOT_RUN,
      git: gitRunner,
      codeHost: NOT_RUN,
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err: errText };
  }
  return { fake, cli };
}

type Hq = ReturnType<typeof hqWorld>;

/** The transport that runs `devd <args>` on HQ with the variables of the ssh command. */
function bridge(hq: Hq, fault: Fault, seen: string[][]): Transport {
  return {
    async exec(_machine, argv, opts) {
      seen.push([...argv]);
      if (fault === "unreachable") {
        return err<TransportError>({ kind: "timeout", timeoutMs: HQ_MS });
      }
      if (fault === "forward") {
        return err<TransportError>({ kind: "spawn-failed", executable: "ssh", detail: "refused" });
      }
      const at = argv.indexOf("env");
      const devd = argv.indexOf("devd");
      const env = Object.fromEntries(
        argv
          .slice(at + 1, devd)
          .map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]),
      );
      const secret = opts?.stdin?.trim();
      const res = await hq.cli(argv.slice(devd + 1), {
        ...env,
        ...(secret === undefined ? {} : { DEVD_SESSION_SECRET: secret }),
      });
      return ran(res.code, res.out, res.err);
    },
  };
}

type Path = "hq" | "acmeco";

/** An Engineer's `devd card comment`: `run` is its CLI call, `sent` the HQ requests it made. */
function engineer(path: Path, fault: Fault, session = "eng-1", role = "engineer") {
  // On HQ itself there is no transport: an unopenable store is "unreachable", an unreadable
  // key file is the "forward" failure. On a acmeco host both are transport failures.
  const hqFault = path === "hq" || fault === "tracker" ? fault : null;
  const hq = hqWorld(hqFault, hqFault === "forward" ? join(tempDir(), "absent.key") : undefined);
  const seen: string[][] = [];
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: CONNECTIONS, projects: PROJECTS, hq: HQ_SSH }),
  );
  const env: Record<string, string> = {
    DEVD_SESSION_ID: session,
    DEVD_SESSION_SECRET: secretOf(session),
    DEVD_ROLE: role,
    DEVD_CARD: "A-1",
  };
  async function run(argv: readonly string[]) {
    if (path === "hq") {
      return hq.cli(argv, env);
    }
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("the Engineer side has no tracker");
      },
      reviewer: NOT_RUN,
      verifyResults: storedVerifyResults,
      runner: NOT_RUN,
      git: gitRunner,
      codeHost: NOT_RUN,
      readStdin: async () => "",
      transport: bridge(hq, fault, seen),
    };
    return { code: await main(argv, deps), out, err: errText };
  }
  return { hq, seen, env, run };
}

const PATHS: readonly Path[] = ["hq", "acmeco"];

describe("devd card comment from an Engineer session", () => {
  for (const path of PATHS) {
    describe(`Engineer on ${path}`, () => {
      test("HQ posts the exact text on the Engineer's card; the key stays out of its env", async () => {
        const e = engineer(path, null);
        const before = JSON.stringify([e.env, process.env]);
        const res = await e.run(["card", "comment", "A-1", TEXT, "--project", "p"]);
        expect(res).toEqual({ code: 0, out: "commented on A-1\n", err: "" });
        expect(e.hq.fake.comments).toEqual([{ id: "A-1", body: TEXT }]);
        expect(before).not.toContain(KEY);
        expect(JSON.stringify([e.env, process.env])).not.toContain(KEY);
        expect(JSON.stringify(e.seen)).not.toContain(KEY);
        if (path === "acmeco") expect(e.seen).toHaveLength(1);
      });

      test("a request that names another card is refused and posts nothing", async () => {
        const e = engineer(path, null);
        const res = await e.hq.cli(
          ["card", "comment", "A-2", TEXT, "--forwarded", "--project", "p"],
          {
            DEVD_SESSION_ID: "eng-1",
            DEVD_SESSION_SECRET: secretOf("eng-1"),
            DEVD_ROLE: "engineer",
          },
        );
        expect(res.code).not.toBe(0);
        expect(res.err).toContain("assigned to A-1, not A-2");
        expect(e.hq.fake.comments).toEqual([]);
        expect((await e.run(["card", "comment", "A-2", TEXT, "--project", "p"])).code).not.toBe(0);
        expect(e.hq.fake.comments).toEqual([]);
      });

      test("a forged identity is refused and posts nothing", async () => {
        const e = engineer(path, null);
        for (const sid of ["eng-forged", "tl-1"]) {
          const res = await e.hq.cli(
            ["card", "comment", "A-1", TEXT, "--forwarded", "--project", "p"],
            { DEVD_SESSION_ID: sid, DEVD_SESSION_SECRET: secretOf(sid), DEVD_ROLE: "engineer" },
          );
          expect(res.code).not.toBe(0);
          expect(res.err).toContain(sid);
        }
        const forged = engineer(path, null, "eng-forged");
        expect(
          (await forged.run(["card", "comment", "A-1", TEXT, "--project", "p"])).code,
        ).not.toBe(0);
        expect(e.hq.fake.comments).toEqual([]);
        expect(forged.hq.fake.comments).toEqual([]);
      });

      test("an Engineer that names another Engineer's session id is refused and posts nothing", async () => {
        const e = engineer(path, null);
        const stolen = { DEVD_SESSION_ID: "eng-2", DEVD_SESSION_SECRET: secretOf("eng-1") };
        const direct = await e.hq.cli(
          ["card", "comment", "A-2", TEXT, "--forwarded", "--project", "p"],
          { ...stolen, DEVD_ROLE: "engineer" },
        );
        expect(direct.code).not.toBe(0);
        expect(direct.err).toContain("does not match session eng-2");
        Object.assign(e.env, stolen);
        expect((await e.run(["card", "comment", "A-2", TEXT, "--project", "p"])).code).not.toBe(0);
        expect(e.hq.fake.comments).toEqual([]);
      });

      test("a request with no identity is refused and posts nothing", async () => {
        const e = engineer(path, null);
        const res = await e.hq.cli(
          ["card", "comment", "A-1", TEXT, "--forwarded", "--project", "p"],
          {},
        );
        expect(res.code).not.toBe(0);
        expect(res.err).toContain("no session identity");
        expect(e.hq.fake.comments).toEqual([]);
      });

      const faults: Fault[] = ["unreachable", "forward", "tracker"];
      for (const fault of faults) {
        test(`${fault} failure exits nonzero, shows no key and posts nothing`, async () => {
          const e = engineer(path, fault);
          const res = await e.run(["card", "comment", "A-1", TEXT, "--project", "p"]);
          expect(res.code).not.toBe(0);
          expect(res.err).toContain("devd card:");
          expect(res.err.trim()).not.toBe("");
          expect(res.out + res.err).not.toContain(KEY);
          expect(e.hq.fake.comments).toEqual([]);
        });
      }
    });
  }
});
