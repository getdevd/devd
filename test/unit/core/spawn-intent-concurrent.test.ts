/** Two spawns for one card choose their machine at the same moment: neither may fail on the lock. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

test("a peer write between the machine read and the intent write does not fail the spawn", () => {
  const path = join(tempDir(), "devd.db");
  let peerWrote: boolean | undefined;
  let peer: Database | undefined;
  // The clock is read after the machine's power row and before the intent row is written. A
  // peer connection that tries to write there must wait for the spawn's write lock, so it
  // cannot commit in between and leave the spawn with a stale read.
  class PeerClock extends FakeClock {
    override now(): number {
      if (peer !== undefined && peerWrote === undefined) {
        peer.run("PRAGMA busy_timeout = 0");
        try {
          peer.run("INSERT INTO spawn_intents (id, machine, expires_at) VALUES ('peer', 'm', 1)");
          peerWrote = true;
        } catch {
          peerWrote = false;
        }
      }
      return NOW;
    }
  }
  const clock = new PeerClock(NOW);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  peer = new Database(path);
  const store = opened.value;
  let added: boolean | undefined;
  expect(() => {
    added = store.addSpawnIntent("first", "m", 60_000);
  }).not.toThrow();
  expect(added).toBe(true);
  expect(peerWrote).toBe(false);
  expect(opened.value.activeSpawnIntents("m")).toEqual(["first"]);
  peer.close();
});
