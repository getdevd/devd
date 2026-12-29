import { expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { linuxInteractiveLaunch } from "../../../src/sessions/linux-launch.ts";
import { type SessionSpec, type SessionTarget, sessionEnv } from "../../../src/sessions/runner.ts";

const KEY = "lin_api_SECRETVALUE0123456789";
const CARD = CardId.parse("C-1");
const VERIFIER: SessionTarget = { role: "engineer", card: CARD, verifier: true };

function spec(target: SessionTarget): SessionSpec {
  return {
    target,
    cwd: "/x",
    rolePromptFile: "/r",
    firstMessage: "m",
    env: { HOME: "/h", PATH: "/usr/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
    trackerKey: { A_LINEAR_API_KEY: KEY },
  };
}

test("a verifier session gets its project's key by name", () => {
  expect(sessionEnv(spec(VERIFIER), "s1").A_LINEAR_API_KEY).toBe(KEY);
});

test("an Engineer, a TL and a tester session get no key", () => {
  for (const target of [
    { role: "engineer", card: CARD },
    { role: "tl", project: "pa" },
    { ...VERIFIER, tester: true },
  ] satisfies SessionTarget[])
    expect(sessionEnv(spec(target), "s1").A_LINEAR_API_KEY).toBeUndefined();
});

test("no launch argument or file holds the value, plain or encoded", () => {
  const s = spec(VERIFIER);
  const env = sessionEnv(s, "s1");
  expect(env.A_LINEAR_API_KEY).toBe(KEY);
  const plan = linuxInteractiveLaunch(s, ["claude"], env, {
    sessionId: "s1",
    secretPath: "/run/s1.secret",
    messagePath: "/run/s1.msg",
  });
  expect(plan.args).toContain("A_LINEAR_API_KEY");
  const seen = JSON.stringify([plan.args, plan.secretFile, plan.varsFile, plan.messageFile]);
  for (const form of [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("hex")])
    expect(seen).not.toContain(form);
  expect(plan.varsFile).toBeUndefined();
});
