import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { keepSessionSecrets, sessionSecretsToScrub } from "../../../src/core/verifier-secrets.ts";
import { captureEndedPane, savedEndedPane } from "../../../src/sessions/ended-pane.ts";
import { linuxInteractiveLaunch } from "../../../src/sessions/linux-launch.ts";
import type { EndedPane, SessionError, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-0000000000aa";
const VALUE = "pw-9f8e7d6c5b4a";

class PaneRunner extends StubRunner {
  override async endedPane(): Promise<Result<EndedPane, SessionError>> {
    return ok({ lines: [`length 15`, `value ${VALUE}`], dead: true, code: 0 });
  }
}

function home() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  return dir;
}

function row(dir: string, sid: string): SessionRow {
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: sid,
    name: "ver:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: sid,
    cwd: dir,
    status: "running",
    started_at: 1,
    verifier: true,
  });
  const found = opened.value.getSession(sid);
  if (found === null) throw new Error("no row");
  return found;
}

async function saved(sid: string, how: "held" | "lost" | "none", times = 1) {
  const dir = home();
  const env = { HOME: dir };
  if (how === "held") keepSessionSecrets(env, sid, { SHOP_PW: VALUE });
  if (how === "lost") {
    mkdirSync(join(dir, ".devd", "verifier-scrub"), { recursive: true });
    writeFileSync(join(dir, ".devd", "verifier-scrub", `${sid}.names`), "SHOP_PW");
  }
  const clock = new FakeClock(1_800_000_000_000);
  const ended = row(dir, sid);
  for (let i = 0; i < times; i++) {
    clock.advance(1_000);
    await captureEndedPane(ended, new PaneRunner(), {
      clock,
      logger: new MemoryLogger(clock),
      env,
    });
  }
  return { pane: savedEndedPane(env, sid), env, dir };
}

test("every capture holds the variable name where the exact value was", async () => {
  const { pane, env } = await saved(SID, "held", 2);
  expect(pane).toContain("length 15");
  expect(pane).toContain("value SHOP_PW");
  expect(pane).not.toContain(VALUE);
  expect(sessionSecretsToScrub(env, SID)).toEqual(ok({ SHOP_PW: VALUE }));
});

test("the value is never written to the devd home", async () => {
  const { dir } = await saved("00000000-0000-4000-8000-0000000000ab", "held");
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((f) =>
      f.isDirectory() ? walk(join(d, f.name)) : [join(d, f.name)],
    );
  const holding = walk(join(dir, ".devd")).filter(
    (f) => !f.includes(".db") && readFileSync(f).includes(VALUE),
  );
  expect(holding).toEqual([]);
});

test("a session that needs scrubbing and no longer has its values drops the pane", async () => {
  const { pane } = await saved("00000000-0000-4000-8000-0000000000ac", "lost");
  expect(pane).toContain("pane not saved");
  expect(pane).not.toContain(VALUE);
});

test("a session that started with no secrets saves the pane as before", async () => {
  expect((await saved("00000000-0000-4000-8000-0000000000ad", "none")).pane).toContain(VALUE);
});

test("the launch puts the values in a 0600 file the unit reads, never in the env or on a command line", () => {
  const spec: SessionSpec = {
    target: { role: "engineer", card: LinearId.parse("A-1"), verifier: true },
    cwd: "/w",
    rolePromptFile: "/r.md",
    firstMessage: "go",
    env: {},
    secretEnv: { SHOP_PW: VALUE },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const plan = linuxInteractiveLaunch(
    spec,
    ["claude"],
    { HOME: "/h" },
    {
      sessionId: SID,
      secretPath: "/lock/secret-x",
    },
  );
  expect(plan.varsFile?.path).toBe("/lock/secret-x.vars");
  expect(plan.varsFile?.content).toBe(
    `DEVD_VERIFIER_SECRET_NAMES ${Buffer.from("SHOP_PW").toString("base64")}\nSHOP_PW ${Buffer.from(VALUE).toString("base64")}\n`,
  );
  // The loader runs after the credential removals, so an accepted name is not unset.
  const words = plan.args.join(" ");
  expect(words.indexOf("devd-vars")).toBeGreaterThan(words.lastIndexOf(" -u "));
  expect(JSON.stringify(plan.args)).not.toContain(VALUE);
  expect(JSON.stringify(plan.env)).not.toContain(VALUE);
  expect(plan.args.join(" ")).toContain("devd-vars");
});
