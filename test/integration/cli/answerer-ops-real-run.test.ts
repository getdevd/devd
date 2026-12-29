import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const QUOTE = "Ops may spend 1 USD more on a staging run.";
const DECISIONS = `- ${QUOTE} (decision d-00000001, added 2026-11-01, scope ops)\n`;

test("a poll pass answers an ask to ops from a standing decision", async () => {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { devd: { repo: "/r/o/d" } },
      answerer: { model: "claude-haiku-5-5", recipients: ["em", "tl", "ops"] },
    }),
  );
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  const clock = new FakeClock(Date.UTC(2026, 9, 20, 12));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  liveSender(store, "eng:A-1");
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "ops",
    text: "can I spend 1 USD more on a staging run?",
  });
  const runner = new StubRunner();
  Object.defineProperty(runner, "once", {
    value: async (req: Parameters<SessionRunner["once"]>[0] & { schema: ZodType }) => {
      const items = [{ id: ask, action: "answer", quote: QUOTE, text: "Yes, up to 1 USD." }];
      return ok({
        value: req.schema.parse({ items }),
        usage: {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      });
    },
  });
  const cwd = join(root, "cwd");
  mkdirSync(cwd);
  const deps: CliDeps = {
    clock,
    env: { HOME: root },
    cwd,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify");
    },
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: gitRunner,
    readStdin: async () => "",
  };
  const cfg = loadConfig(join(home, "config.json"));
  expect(cfg.ok).toBe(true);
  if (!cfg.ok) return;
  await checkSessions(deps, cfg.value, async () => ok({ rows: [], warnings: [] }));
  const replies = store.messagesOf(["eng:A-1"]).filter((m) => m.from_addr === "auto:ops");
  expect(replies).toHaveLength(1);
  expect(replies[0]?.reply_to).toBe(ask);
  expect(replies[0]?.text).toContain(`Decision: ${QUOTE}`);
  console.log(replies[0]?.text);
});
