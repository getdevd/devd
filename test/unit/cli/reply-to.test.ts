import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Kind = "tell" | "ask";
const KINDS: Kind[] = ["tell", "ask"];

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // The sender is the owner (no session); `em` is the other party.
  const mine = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text: "a",
  });
  const theirs = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "b",
  });
  const reply = store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "em",
    to: "owner",
    text: "r",
    reply_to: theirs,
  });
  const other = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:P",
    to: "eng:C-1",
    text: "c",
  });
  const senderOnly = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:C-1",
    text: "d",
  });
  const toOnly = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: "eng:C-1",
    text: "e",
  });
  store.close();

  let paneCalls = 0;
  const delivered: string[] = [];
  let err = "";

  async function run(kind: Kind, args: string[]) {
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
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
        paneCalls++;
        throw new Error("pane used");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    expect(messages.tellCommandWith).toBeDefined();
    const spy = async (_d: CliDeps, _c: string, dest: string) => {
      delivered.push(dest);
    };
    const cmd = kind === "tell" ? messages.tellCommandWith(spy) : messages.askCommandWith(spy);
    return cmd(args, deps);
  }
  function stored() {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const rows = s.value
      .messagesOf(["owner", "em", "eng:C-1", "tl:P"])
      .filter((m) => m.id > toOnly);
    s.value.close();
    return rows;
  }
  return {
    run,
    stored,
    ids: { mine, theirs, reply, other, senderOnly, toOnly },
    paneCalls: () => paneCalls,
    delivered,
    err: () => err,
  };
}

describe("--reply-to on tell and ask", () => {
  for (const kind of KINDS) {
    const type = kind === "tell" ? "message" : "ask";
    test(`${kind} stores the pointer, in both directions and to a reply`, async () => {
      const s = setup();
      for (const id of [s.ids.mine, s.ids.theirs, s.ids.reply]) {
        expect(await s.run(kind, ["em", "x", "--reply-to", String(id)])).toBe(0);
      }
      const rows = s.stored();
      expect(rows.map((m) => [m.type, m.reply_to])).toEqual([
        [type, s.ids.mine],
        [type, s.ids.theirs],
        [type, s.ids.reply],
      ]);
    });

    test(`${kind} refuses a missing message and other conversations`, async () => {
      const s = setup();
      for (const id of [999999, s.ids.other, s.ids.senderOnly, s.ids.toOnly]) {
        expect(await s.run(kind, ["em", "x", "--reply-to", String(id)])).toBe(1);
      }
      expect(s.stored()).toEqual([]);
    });

    test(`${kind} passes the number on to the store`, async () => {
      const s = setup();
      const spy = spyOn(Store.prototype, "addMessage").mockReturnValue(1);
      try {
        for (const n of [1, Number.MAX_SAFE_INTEGER]) {
          expect(await s.run(kind, ["em", "x", "--reply-to", String(n)])).toBe(0);
          expect(spy.mock.calls.at(-1)?.[0].reply_to).toBe(n);
        }
      } finally {
        spy.mockRestore();
      }
    });

    test(`${kind} exits 2 on a bad value and stores nothing`, async () => {
      const s = setup();
      const spy = spyOn(Store.prototype, "addMessage").mockReturnValue(1);
      try {
        const bad = [
          ["--reply-to", "12junk"],
          ["--reply-to", "1.5"],
          ["--reply-to", "0"],
          ["--reply-to", "-3"],
          ["--reply-to", "+1"],
          ["--reply-to", "1e2"],
          ["--reply-to", " 1"],
          ["--reply-to", "1 "],
          ["--reply-to", "9007199254740992"],
          ["--reply-to", "99999999999999999999"],
          ["--reply-to"],
          ["--reply-to", "--pane"],
          ["--reply-to", "--json"],
        ];
        for (const extra of bad) expect(await s.run(kind, ["em", "x", ...extra])).toBe(2);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(s.stored()).toEqual([]);
      expect(s.paneCalls()).toBe(0);
      expect(s.delivered).toEqual([]);
    });

    test(`${kind} exits 2 with --pane and --reply-to, in both orders`, async () => {
      const s = setup();
      const id = String(s.ids.mine);
      const orders = [
        ["--reply-to", id, "--pane"],
        ["--pane", "--reply-to", id],
      ];
      for (const extra of orders) expect(await s.run(kind, ["em", "x", ...extra])).toBe(2);
      expect(s.stored()).toEqual([]);
      expect(s.paneCalls()).toBe(0);
      expect(s.delivered).toEqual([]);
    });
  }

  test("the usage text names the flag", async () => {
    for (const kind of KINDS) {
      const s = setup();
      await s.run(kind, []);
      expect(s.err()).toContain("--reply-to <id>");
    }
  });
});
