import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeOwnerHttp } from "../../helpers/fake-owner-http.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { cleanOutsideRead, routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const warnings = (text: string) => text.match(/warning: owner push/g)?.length ?? 0;

type Behaviour = "ok" | "error" | "throw";

function world(opts: { file?: "ok" | "none"; idleVm?: boolean } = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const owner = new FakeOwnerHttp();
  owner.noIds = true;
  const machines = {
    vm: {
      slots: 1,
      ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
    },
  };
  const config = {
    ...(opts.file === "none" ? {} : { owner_push: { transport_url: owner.url } }),
    ...(opts.idleVm ? { machines } : {}),
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(1_800_000_000_000);
  const providers = fakeProviders({ vm1: "running" });
  const transport = routedTransport((c) =>
    ran(
      0,
      cleanOutsideRead(c.argv) ??
        '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}',
    ),
  );
  const sent: string[] = [];
  const behave: Behaviour[] = [];
  let calls = 0;
  owner.onSend = async (text) => {
    calls++;
    const how = behave.shift() ?? "ok";
    if (how === "throw") throw new Error("boom");
    if (how === "error") return "refuse";
    sent.push(text);
  };
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  async function poll() {
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        errText += t;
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
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      probe: fakeProbe({ platform: process.platform }),
      ownerFetch: owner.fetch,
      providers: providers.factory,
      transport,
    };
    const code = await main(["poll"], deps);
    // Without claude_model the session and tick stages warn; those lines are not under test.
    const warnings = errText
      .split("\n")
      .filter((l) => l.includes("owner push"))
      .join("\n");
    return { code, err: warnings };
  }
  // "poll" is a devd sender with no session: the push rules skip only its role check.
  const tell = (text: string, from = "poll", to = "owner") =>
    db((s) => s.addMessage({ kind: "session-tell", type: "message", from, to, text }));
  const ask = (text: string) =>
    db((s) => s.addMessage({ kind: "session-ask", type: "ask", from: "poll", to: "owner", text }));
  const events = (kind: string) => db((s) => s.eventsOfKind(kind).map((e) => e.data));
  const stops = () => providers.calls.filter((c) => c.method === "stop").length;
  if (opts.idleVm)
    db((st) =>
      st.setMachinePower({
        machine: "vm",
        state: "running",
        changed_at: 0,
        idle_polls: 15,
        idle_since: 0,
      }),
    );
  return { poll, stops, tell, ask, db, events, sent, behave, clock, calls: () => calls };
}

describe("devd poll pushes owner messages", () => {
  test("starts after the backlog and sends tagged text once", async () => {
    const w = world();
    w.tell("BLOCKED: old");
    expect((await w.poll()).err).toBe("");
    expect(w.events("owner.push-start")).toEqual([{ message: 1 }]);
    expect(w.sent).toEqual([]);
    for (const tag of ["BLOCKED:", "RELEASE:", "SUMMARY"])
      w.tell(`${tag} release 0.8.23 is installed.`);
    w.tell("FYI: nothing to do");
    w.tell("Lead: status");
    w.tell("action: lower case");
    await w.poll();
    expect(w.sent).toEqual([
      "BLOCKED: release 0.8.23 is installed.",
      "RELEASE: release 0.8.23 is installed.",
      "SUMMARY release 0.8.23 is installed.",
    ]);
    expect(w.events("owner.push")).toHaveLength(3);
    await w.poll();
    expect(w.sent).toHaveLength(3);
    expect(w.events("owner.push-start")).toHaveLength(1);
  });

  test("a tagged ask is pushed, and an untagged one is refused", async () => {
    const w = world();
    await w.poll();
    w.ask("ship it?");
    w.ask("BLOCKED: ship it?");
    await w.poll();
    expect(w.sent).toEqual(["BLOCKED: ship it?"]);
    for (const t of w.sent)
      expect(t).not.toMatch(/devd ask|from owner|answer on HQ|undefined|\[\]/);
  });

  test("cuts a text over 300 characters with an ellipsis", async () => {
    const w = world();
    await w.poll();
    w.tell(`BLOCKED: ${"y".repeat(292)}`);
    w.tell(`BLOCKED: ${"y".repeat(291)}`);
    await w.poll();
    expect(w.sent[0]).toBe(`BLOCKED: ${"y".repeat(290)}…`);
    expect(w.sent[0]).toHaveLength(300);
    expect(w.sent[1]).toBe(`BLOCKED: ${"y".repeat(291)}`);
    expect(w.sent[1]).toHaveLength(300);
  });

  test("skips answers, other addresses and acked rows; keeps expired and repeated tells", async () => {
    const w = world();
    await w.poll();
    w.ask("BLOCKED: q");
    const mine = w.db((s) =>
      s.addMessage({ kind: "session-ask", type: "ask", from: "owner", to: "tl:p", text: "mine" }),
    );
    const answered = w.db((s) => s.answerMessage(mine, "tl:p", "an answer"));
    expect(answered.ok).toBe(true);
    w.tell("BLOCKED: other", "x", "tl:devd");
    const acked = w.tell("BLOCKED: acked");
    w.db((s) => s.ackMessages([acked], ["owner"]));
    w.tell("BLOCKED: old tell");
    w.clock.advance(25 * 3_600_000);
    w.tell("BLOCKED: same", "poll");
    w.tell("BLOCKED: same", "poll");
    await w.poll();
    expect(w.sent).toEqual(["BLOCKED: q", "BLOCKED: old tell", "BLOCKED: same", "BLOCKED: same"]);
  });

  test("pushes a message and an ask to the owner but not a reply", async () => {
    const w = world();
    await w.poll();
    w.ask("BLOCKED: q");
    w.tell("BLOCKED: a message");
    const mine = w.db((s) =>
      s.addMessage({ kind: "session-ask", type: "ask", from: "owner", to: "tl:p", text: "mine" }),
    );
    expect(w.db((s) => s.answerMessage(mine, "tl:p", "a reply")).ok).toBe(true);
    await w.poll();
    expect(w.sent).toEqual(["BLOCKED: q", "BLOCKED: a message"]);
  });

  test("sends 5 per poll, oldest first, and counts failures as calls", async () => {
    const w = world();
    await w.poll();
    w.tell("fyi untagged");
    for (let i = 0; i < 7; i++) w.tell(`BLOCKED: m${i}`);
    await w.poll();
    expect(w.sent).toHaveLength(5);
    await w.poll();
    expect(w.sent.map((t) => t.split(": ")[1])).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6"]);

    const f = world();
    await f.poll();
    for (let i = 0; i < 7; i++) f.tell(`BLOCKED: m${i}`);
    f.behave.push("ok", "error", "ok", "throw", "error");
    const before = f.calls();
    await f.poll();
    expect(f.calls() - before).toBe(5);
    await f.poll();
    await f.poll();
    expect(new Set(f.sent.map((t) => t.split(": ")[1]))).toEqual(
      new Set(["m0", "m1", "m2", "m3", "m4", "m5", "m6"]),
    );
  });

  test.each<Behaviour>(["error", "throw"])(
    "a seam that %ss is a warning and a retry",
    async (how) => {
      const w = world({ idleVm: true });
      const base = await w.poll();
      expect(w.stops()).toBe(1);
      w.db((st) =>
        st.setMachinePower({
          machine: "vm",
          state: "running",
          changed_at: 0,
          idle_polls: 15,
          idle_since: 0,
        }),
      );
      const id = w.tell("BLOCKED: x");
      w.behave.push(how);
      const bad = await w.poll();
      expect(w.stops()).toBe(2);
      expect(w.events("owner.push")).toEqual([]);
      expect(warnings(bad.err)).toBe(1);
      expect(bad.code).toBe(base.code);
      await w.poll();
      expect(w.events("owner.push")).toEqual([{ message: id }]);
    },
  );

  test("survives a reopen of the store", async () => {
    const w = world();
    await w.poll();
    const a = w.tell("BLOCKED: a");
    const b = w.tell("BLOCKED: b");
    w.behave.push("ok", "error");
    await w.poll();
    expect(w.sent).toHaveLength(1);
    await w.poll();
    expect(w.sent.map((t) => t.split(": ")[1])).toEqual(["a", "b"]);
    expect(w.events("owner.push-start")).toHaveLength(1);
    expect(w.events("owner.push")).toEqual([{ message: a }, { message: b }]);
  });

  test("an empty store starts at 0", async () => {
    const w = world();
    await w.poll();
    expect(w.events("owner.push-start")).toEqual([{ message: 0 }]);
    w.ask("BLOCKED: q");
    await w.poll();
    await w.poll();
    expect(w.sent).toHaveLength(1);
  });

  test("no file is silent and hands the owner address to the EM, once", async () => {
    const off = world({ file: "none" });
    expect((await off.poll()).err).toBe("");
    expect((await off.poll()).err).toBe("");
    expect(off.events("owner.push-start")).toEqual([{ message: 0, via: "em" }]);
  });
});
