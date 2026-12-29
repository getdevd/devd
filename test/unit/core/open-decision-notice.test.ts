import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const text = (...lines: string[]) => `## Open decisions\n\n${lines.join("\n")}\n`;
const owner = (n: number, topic: string) => `O${n} | who: owner | topic: ${topic} | needed: x`;

function open() {
  const s = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

describe("owner notice of open decisions", () => {
  test("one message per milestone, sent once", async () => {
    const mod = await import("../../../src/core/open-decision-notice.ts").catch(() => null);
    expect(mod?.noticeOwnerOfOpenDecisions).toBeDefined();
    const noticeOwnerOfOpenDecisions = mod?.noticeOwnerOfOpenDecisions ?? (() => []);
    const store = open();
    const cards = [
      { id: "MOX-5001", milestone: "M1", description: text(owner(1, "sudo")) },
      {
        id: "MOX-5002",
        milestone: "M1",
        description: text(owner(1, "firewall"), "O2 | who: tl | topic: skip | needed: x"),
      },
      { id: "MOX-5003", milestone: "M2", description: text(owner(1, "spend cap")) },
      { id: "MOX-5004", milestone: "M2", description: "none" },
    ];
    const sent = noticeOwnerOfOpenDecisions(store, cards);
    expect(sent).toHaveLength(2);
    const bodies = sent.map((id) => store.getMessage(id)?.text ?? "");
    expect(bodies[0]).toStartWith("ACTION:");
    expect(bodies[0]).toContain("sudo (card MOX-5001)");
    expect(bodies[0]).toContain("firewall (card MOX-5002)");
    expect(bodies[0]).not.toContain("spend cap");
    expect(bodies[0]).not.toContain("skip");
    expect(bodies[1]).toContain("spend cap (card MOX-5003)");
    expect(bodies[1]).not.toContain("sudo");
    expect(store.getMessage(sent[0] ?? 0)?.to_addr).toBe("em");
    expect(noticeOwnerOfOpenDecisions(store, cards)).toEqual([]);
    const more = [
      ...cards,
      { id: "MOX-5005", milestone: "M2", description: text(owner(1, "new host")) },
    ];
    expect(noticeOwnerOfOpenDecisions(store, more)).toHaveLength(1);
    store.close();
  });
});
