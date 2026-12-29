/** On a one-machine install `em` reads what is sent to `tl:<project>` and `ops`. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { standInAddresses } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const projects = { devd: {} };

function rig(config: { machines?: object }) {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.openAt(join(tempDir(), "devd.db"), { ...config, projects }, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const send = (to: string) =>
    store.addMessage({ kind: "session-ask", type: "ask", from: "eng:X-1", to, text: `ask ${to}` });
  return { store, send };
}

describe("standInAddresses", () => {
  test("lists the lead and ops addresses on a one-machine config only", () => {
    expect(standInAddresses({ projects })).toEqual(["tl:devd", "ops"]);
    expect(standInAddresses({ projects, machines: {} })).toEqual([]);
    expect(standInAddresses({ projects, hq: "x" })).toEqual([]);
  });
});

describe("em on a one-machine install", () => {
  test("lists, acks and points for the lead and ops rows", () => {
    const { store, send } = rig({});
    const a = send("tl:devd");
    const b = send("ops");
    expect(store.pendingMessages(["em", "s1"]).map((m) => m.id)).toEqual([a, b]);
    store.appendEvent("message.pointer-pushed", { message: a });
    expect(store.pointers(["em"]).map((p) => p.message)).toEqual([a]);
    expect(store.ackMessages([a, b], ["em"]).ok).toBe(true);
    expect(store.pendingMessages(["em"])).toEqual([]);
    expect(store.hasAckSince(["em"], 0)).toBe(true);
  });

  test("another role lists the same rows as before", () => {
    const { store, send } = rig({});
    send("tl:devd");
    expect(store.pendingMessages(["lead"])).toEqual([]);
    expect(store.pendingMessages(["tl:devd"]).length).toBe(1);
    expect(store.ackMessages([1], ["lead"]).ok).toBe(false);
  });
});

describe("em on a config with machines", () => {
  test("lists neither row and its ack is refused", () => {
    const { store, send } = rig({ machines: {} });
    const a = send("tl:devd");
    const b = send("ops");
    expect(store.pendingMessages(["em"])).toEqual([]);
    expect(store.ackMessages([a, b], ["em"]).ok).toBe(false);
    expect(store.hasAckSince(["em"], 0)).toBe(false);
  });
});
