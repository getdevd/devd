/**
 * A verify refused for an unread TL tell opens one blocker for the session's card, with the
 * typed cause and a config remedy that names `devd inbox`. Runs the real `devd verify` command.
 * Command: bun test test/unit/verify/unread-tl-tell-blocker.test.ts
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

test("an unread TL tell refuses a verify and opens one typed blocker, once", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: "/r/o/one" } },
      // An install with a tech lead: the blocker is held by `tl:p`.
      machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
    }),
  );
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: START,
  });
  opened.value.setSessionSecretHash("s1", hashSessionSecret("sec"));
  opened.value.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "s1",
    text: "read this",
    acked: false,
  });
  opened.value.close();
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const run = async () => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: "s1", DEVD_SESSION_SECRET: "sec" },
      cwd: markCheckout(home),
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
    };
    return main(["verify", "--card", "A-1", "--check", check], deps);
  };
  expect(await run()).not.toBe(0);
  expect(await run()).not.toBe(0);
  expect(err).toContain("unread tell from your TL");
  const read = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!read.ok) throw new Error(read.error.kind);
  const [b, ...rest] = read.value.listBlockers({ card: "A-1" });
  read.value.close();
  expect(rest).toEqual([]);
  expect(b).toMatchObject({
    owner: "tl:p",
    cause: "verify.unread-tl-tell",
    remedy_kind: "config",
    deadline_at: START + 30 * 60_000,
  });
  expect(b?.remedy).toBe("devd inbox");
  expect(b?.detail).not.toContain("read this");
});
