import { afterEach, beforeEach } from "bun:test";
import { type EventBound, Store } from "../../src/core/store.ts";

/** The event kinds whose checks read one key, never the whole kind. */
const NARROW = new Set(["tick.act", "tick.flag"]);

/**
 * Makes every Store throw when product code reads all `tick.act` or `tick.flag` events, for the tests of
 * one file, when the Engineer stop or the Engineer check reads every session, and when the
 * audit reads every tracker card to look up the one card it found. A check that
 * should read one key or one name then fails its test.
 */
export function forbidWideTickReads(): void {
  const original = Store.prototype.eventsOfKind;
  beforeEach(() => {
    Store.prototype.eventsOfKind = function (this: Store, ...args: (string | EventBound)[]) {
      // A test may read the whole kind to check what was written; only product code may not.
      const caller = new Error().stack?.split("\n")[2] ?? "";
      if (caller.includes("/src/"))
        for (const a of args)
          if (typeof a === "string" && NARROW.has(a)) throw new Error(`wide read of ${a}`);
      return Reflect.apply(original, this, args);
    };
  });
  const sessions = Store.prototype.listSessions;
  const cards = Store.prototype.listTrackerCards;
  beforeEach(() => {
    Store.prototype.listTrackerCards = function (this: Store) {
      // The audit's Todo scan and its blocked scan read every card; the lookup of the card a
      // check found does not.
      const caller = new Error().stack?.split("\n")[2] ?? "";
      if (
        caller.includes("/src/tick/audit.ts") &&
        !/\b(readyNoEngineer|blockedNoAsk|idleSlot)\b/.test(caller)
      )
        throw new Error("wide read of tracker cards");
      return Reflect.apply(cards, this, []);
    };
  });
  beforeEach(() => {
    Store.prototype.listSessions = function (this: Store) {
      const caller = new Error().stack?.split("\n")[2] ?? "";
      if (/\b(stopRow|hasEngineer)\b/.test(caller)) throw new Error("wide read of sessions");
      return Reflect.apply(sessions, this, []);
    };
  });
  afterEach(() => {
    Store.prototype.eventsOfKind = original;
    Store.prototype.listSessions = sessions;
    Store.prototype.listTrackerCards = cards;
  });
}
