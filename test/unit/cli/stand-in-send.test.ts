/** A send to a stopped tech lead or `ops` is delivered where the chief of staff holds that address. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

const clock = new FakeClock(1_800_000_000_000);
const MACHINES = {
  a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
};

type Role = "tl" | "operator" | "engineer";
const rows: readonly { name: string; role: Role; card: string | null }[] = [
  { name: "tl:devd", role: "tl", card: null },
  { name: "ops", role: "operator", card: null },
  { name: "eng:MOX-1", role: "engineer", card: "MOX-1" },
];

function world(alone: boolean) {
  const home = homeWith({
    operator: { enabled: true },
    machines: MACHINES,
    chief_of_staff: { alone },
    projects: { devd: { repo: "/r/o/devd" } },
  });
  const opened = Store.open(join(home, ".devd/devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  rows.forEach((r, i) => {
    store.insertSession({
      session_id: `s${i}`,
      name: r.name,
      role: r.role,
      card_id: r.card,
      project: r.role === "operator" ? null : "devd",
      machine: "hq",
      runtime: "claude",
      handle: `s${i}`,
      cwd: "/w",
      status: "running",
      started_at: 1 + i,
    });
    store.recordSessionExit(`s${i}`, "stop");
  });
  store.close();
  const send = (argv: string[]) =>
    run(argv, { home, clock, env: { DEVD_ROLE: "tl", DEVD_SESSION: "s2" } });
  const inbox = () => {
    const config = loadConfig(join(home, ".devd/config.json"));
    if (!config.ok) throw new Error("config");
    const again = Store.openAt(join(home, ".devd/devd.db"), config.value, clock);
    if (!again.ok) throw new Error(again.error.kind);
    // The inbox of em alone: the stand-in routing of the store brings in the retired addresses.
    const texts = again.value.pendingMessages(["em"]).map((m) => m.text);
    again.value.close();
    return texts;
  };
  return { send, inbox };
}

describe("a send to a stopped tech lead or ops", () => {
  test("with chief_of_staff.alone true it is delivered to em", async () => {
    const w = world(true);
    const ask = await w.send(["ask", "tl:devd", "Which approach?"]);
    const tell = await w.send(["tell", "ops", "Disk is full."]);
    expect(ask.err).not.toContain("not delivered");
    expect(tell.err).not.toContain("not delivered");
    expect(ask.code).toBe(0);
    expect(tell.code).toBe(0);
    const texts = w.inbox().join("\n");
    expect(texts).toContain("Which approach?");
    expect(texts).toContain("Disk is full.");
  });

  test("with chief_of_staff.alone false it is not delivered", async () => {
    const w = world(false);
    const ask = await w.send(["ask", "tl:devd", "Which approach?"]);
    const tell = await w.send(["tell", "ops", "Disk is full."]);
    expect(ask.code).toBe(1);
    expect(tell.code).toBe(1);
    expect(ask.err).toContain("not delivered");
    expect(tell.err).toContain("not delivered");
  });

  test("a stopped Engineer is not delivered in both configs", async () => {
    for (const alone of [true, false]) {
      const r = await world(alone).send(["tell", "eng:MOX-1", "Go on."]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not delivered: eng:MOX-1 is stopped");
    }
  });
});
