/**
 * An acknowledged slot wake is delivered again once after the repeat interval. A second
 * acknowledgement of the same card and kind keeps the pair answered for the TL session.
 */
import { describe, expect, test } from "bun:test";
import { M1, MIN, world } from "../../helpers/tl-wake-world.ts";

describe("bounded redelivery of an acked wake", () => {
  test("is sent again once, then stays answered", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    expect(await w.pass(31)).toBe("A-1");
    w.ackLast();
    expect(await w.pass(31)).toBeNull();
    expect(await w.pass(600)).toBeNull();
    expect(w.sent().length).toBe(2);
  });

  test("a new TL session gets the wake again", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    expect(await w.pass(31)).toBe("A-1");
    w.ackLast();
    w.clock.advance(MIN);
    w.startTl();
    expect(await w.pass(61)).toBe("A-1");
  });
});
