import { describe, expect, test } from "bun:test";
import { EXIT_HOST_LOADED } from "../../../src/cli/deps.ts";
import { GATE_LIMIT_MS, waitForGate } from "../../../src/cli/verify-gate.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import type { Store } from "../../../src/core/store.ts";
import { type JobKind, resourceGate } from "../../../src/machines/resource-gate.ts";
import { deferredWake } from "../../../src/tick/deferred-wake.ts";
import { gateJob, pinnedArgs, repoKeysOf, startMachines } from "../../../src/tick/job-gate.ts";
import { recordLoad } from "../../../src/tick/load-use.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const GIB = 1024 ** 3;
const MIN = 60_000;

/** The disk reading that `devd tick` stores for a machine. */
const disk = (store: Store, machine: string, good: boolean) =>
  store.appendEvent("machine.disk-read", {
    machine,
    percent: good ? 40 : 97,
    available_bytes: (good ? 100 : 2) * GIB,
    critical: !good,
  });
const load = (store: Store, machine: string, good: boolean) =>
  store.appendEvent("machine.load-read", { machine, load1: good ? 1 : 9, cores: 4 });

const KINDS: readonly JobKind[] = ["engineer", "verifier", "verify", "release"];

describe("resource gate", () => {
  test("a full disk defers with disk, a high load with load, and a good reading is ok", () => {
    const { store } = world();
    expect(resourceGate(store, "w1", "engineer")).toEqual({ result: "ok" });
    disk(store, "w1", false);
    load(store, "w1", true);
    expect(resourceGate(store, "w1", "engineer")).toEqual({ result: "defer", reason: "disk" });
    disk(store, "w1", true);
    load(store, "w1", false);
    expect(resourceGate(store, "w1", "engineer")).toEqual({ result: "defer", reason: "load" });
    load(store, "w1", true);
    expect(resourceGate(store, "w1", "engineer")).toEqual({ result: "ok" });
  });

  test("each job kind is deferred once per reason in 10 passes, starts after a good reading, and sends no message", () => {
    const { store, told } = (() => {
      const w = world();
      return { store: w.store, told: w.told };
    })();
    for (const kind of KINDS) {
      const card = `X-${kind}`;
      const pass = () => gateJob({ store }, { kind, card, machines: ["w1"] });
      disk(store, "w1", false);
      load(store, "w1", true);
      for (let i = 0; i < 10; i++) expect(pass()).toBe(false);
      disk(store, "w1", true);
      load(store, "w1", false);
      for (let i = 0; i < 10; i++) expect(pass()).toBe(false);
      disk(store, "w1", true);
      load(store, "w1", true);
      expect(pass()).toBe(true);
      const mine = store
        .eventsOfKind("job.deferred")
        .filter((e) => e.data.card === card)
        .map((e) => e.data.reason);
      // One event for each reason, then the end of the wait.
      expect(mine).toEqual(["disk", "load", null]);
    }
    expect(told).toHaveLength(0);
    expect(store.messagesOf(["tl:p", "eng:X-engineer"])).toHaveLength(0);
  });

  test("a verifier is not ordered while the gate defers, and is ordered on the pass after a good reading", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    disk(w.store, "hq", false);
    for (let i = 0; i < 5; i++) await w.run();
    expect(w.spawned.filter((a) => a.includes("--verifier"))).toHaveLength(0);
    expect(w.store.eventsOfKind("job.deferred").map((e) => e.data.reason)).toEqual(["disk"]);
    disk(w.store, "hq", true);
    await w.run();
    expect(w.spawned.filter((a) => a.includes("--verifier"))).toHaveLength(1);
  });
});

describe("the machines an Engineer start is gated on", () => {
  const ssh = { host: "h", user: "u", key: "/k" };
  test("an unrelated healthy worker does not bypass a deferral on the only worker that holds the repo", () => {
    const { store } = world();
    const config = {
      projects: { p: { repo: "/a", connection: "c" } },
      machines: {
        w1: { slots: 2, ssh, repos: { p: ["/a"] } },
        // No ssh user and no listed clone of p: w2 cannot hold the repo.
        w2: { slots: 2, repos: { other: ["/b"] } },
      },
    };
    const machines = startMachines({ config, store }, "p", "X-1", ["p"]);
    expect(machines).toEqual(["w1"]);
    disk(store, "w1", false);
    disk(store, "w2", true);
    expect(gateJob({ store }, { kind: "engineer", card: "X-1", machines })).toBe(false);
    expect(store.eventsOfKind("job.deferred").map((e) => e.data.reason)).toEqual(["disk"]);
  });

  test("a card of two repositories is gated on the workers that hold both, not any one of them", () => {
    const { store } = world();
    const config = {
      machines: {
        w1: { slots: 2, ssh, repos: { a: ["/a"] } },
        w2: { slots: 2, ssh, repos: { a: ["/a"], b: ["/b"] } },
      },
    };
    expect(startMachines({ config, store }, "p", "X-1", ["a"])).toEqual(["w1", "w2"]);
    expect(startMachines({ config, store }, "p", "X-1", ["a", "b"])).toEqual(["w2"]);
    expect(repoKeysOf(["spawn", "engineer", "--repo", "a", "--repo", "b"])).toEqual(["a", "b"]);
    disk(store, "w1", true);
    disk(store, "w2", false);
    const machines = startMachines({ config, store }, "p", "X-1", ["a", "b"]);
    expect(gateJob({ store }, { kind: "engineer", card: "X-1", machines })).toBe(false);
  });

  test("the card's host narrows the candidates, and pinnedArgs adds the machine", () => {
    const { store } = world();
    const config = {
      projects: { p: { repo: "/a", connection: "c" } },
      machines: {
        w1: { slots: 2, ssh, repos: { p: ["/a"] } },
        w2: { slots: 2, ssh, repos: { p: ["/a"] } },
      },
    };
    store.saveCardText({
      card_id: LinearId.parse("X-2"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: w2 | output: ~/.devd/proofs/x.txt | assert: On w2.\n    * actor: verifier\n    * host: w2\n    * output: ~/.devd/proofs/x.txt\n",
      saved_at: 1,
    });
    expect(startMachines({ config, store }, "p", "X-1")).toEqual(["w1", "w2"]);
    const machines = startMachines({ config, store }, "p", "X-2");
    expect(machines).toEqual(["w2"]);
    disk(store, "w1", true);
    disk(store, "w2", false);
    expect(gateJob({ store }, { kind: "engineer", card: "X-2", machines })).toBe(false);
    disk(store, "w2", true);
    const open = gateJob({ store }, { kind: "engineer", card: "X-2", machines });
    expect(open).toBe(true);
    expect(pinnedArgs(["spawn", "engineer", "--no-hq"], "w2")).toEqual([
      "spawn",
      "engineer",
      "--no-hq",
      "--machine",
      "w2",
    ]);
    expect(pinnedArgs(["spawn", "--no-hq"], "hq")).toEqual(["spawn", "--no-hq"]);
  });
});

describe("devd verify and the gate", () => {
  const caller = (w: ReturnType<typeof world>) => {
    const id = w.engineer();
    const errs: string[] = [];
    return {
      id,
      errs,
      deps: {
        env: { DEVD_SESSION_ID: id },
        clock: w.clock,
        err: (s: string) => errs.push(s),
      },
    };
  };

  test("it waits for the gate and starts by itself when the reading is good after 2 minutes", async () => {
    const w = world();
    const { deps } = caller(w);
    disk(w.store, "hq", false);
    const start = w.clock.now();
    const sleep = w.clock.sleep.bind(w.clock);
    let slept = 0;
    w.clock.sleep = async (ms: number) => {
      await sleep(ms);
      slept += ms;
      if (slept >= 2 * MIN) disk(w.store, "hq", true);
    };
    const held = await waitForGate(deps, w.store, CardId.parse("A-1"));
    expect(held).toBeNull();
    expect(w.clock.now() - start).toBeGreaterThanOrEqual(2 * MIN);
    expect(w.store.eventsOfKind("job.deferred")).toHaveLength(0);
  });

  test("after 30 minutes it prints the deferred line and exits with the retry code; the tick sends one message when free", async () => {
    const w = world();
    const { deps, errs, id } = caller(w);
    disk(w.store, "hq", false);
    const held = await waitForGate(deps, w.store, CardId.parse("A-1"));
    expect(held).toBe(EXIT_HOST_LOADED);
    expect(errs.join("")).toContain(
      "deferred: disk on hq; end your turn; devd tells you when the machine is free",
    );
    expect(w.clock.now()).toBeGreaterThanOrEqual(GATE_LIMIT_MS);
    deferredWake(w.ctx);
    expect(w.store.messagesOf([`eng:A-1`])).toHaveLength(0);
    disk(w.store, "hq", true);
    deferredWake(w.ctx);
    deferredWake(w.ctx);
    const sent = w.store.messagesOf([`eng:A-1`]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("A-1");
    expect(id).toBeDefined();
  });

  test("a load reading is stored only when the machine crosses its core count", () => {
    const w = world();
    recordLoad(w.ctx, "w1", { load1: 1, cores: 4 });
    recordLoad(w.ctx, "w1", { load1: 2, cores: 4 });
    expect(w.store.eventsOfKind("machine.load-read")).toHaveLength(1);
    expect(resourceGate(w.store, "w1", "engineer")).toEqual({ result: "ok" });
    recordLoad(w.ctx, "w1", { load1: 9, cores: 4 });
    recordLoad(w.ctx, "w1", { load1: 10, cores: 4 });
    expect(w.store.eventsOfKind("machine.load-read")).toHaveLength(2);
    expect(resourceGate(w.store, "w1", "engineer")).toEqual({ result: "defer", reason: "load" });
  });
});
