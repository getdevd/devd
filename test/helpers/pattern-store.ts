import { Database } from "bun:sqlite";
import { FakeClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { EventData, SessionRole, Store } from "../../src/core/store.ts";
import type { PatternInput } from "../../src/metrics/patterns.ts";
import { END } from "../fixtures/retro/patterns.ts";
import type { StoreLib } from "./retro-store.ts";

const YES: true = true;
const SOURCE: StoreLib = { Store, FakeClock, CardId, EventData, SessionRole };

/**
 * Loads a pattern fixture into the store at `path` as the store would have kept it: events and
 * messages at their own times, with the ids the fixture names (it lists them in id order).
 */
export function loadPatternFixture(
  path: string,
  input: PatternInput,
  lib: StoreLib = SOURCE,
): Store {
  const opened = lib.Store.open(path, new lib.FakeClock(END));
  if (!opened.ok) throw new Error(`store: ${opened.error.kind}`);
  const store = opened.value;
  for (const s of input.sessions)
    store.insertSession({
      session_id: s.session_id,
      name: s.session_id,
      role: lib.SessionRole.parse(s.role),
      card_id: s.card_id,
      project: s.project,
      machine: s.machine,
      runtime: s.runtime,
      handle: s.session_id,
      cwd: "/w",
      status: "running",
      started_at: s.started_at,
      ...(s.verifier ? { verifier: YES } : {}),
    });
  for (const card of input.cards)
    store.upsertCard({
      card_id: lib.CardId.parse(card),
      repo: "/r/repo",
      card_class: null,
      spawn_time: null,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
  const raw = new Database(path);
  for (const s of input.sessions)
    raw.run("UPDATE sessions SET status = 'gone', input_tokens = ? WHERE session_id = ?", [
      s.tokens,
      s.session_id,
    ]);
  for (const e of input.events)
    raw.run("INSERT INTO events (id, at, kind, data) VALUES (?, ?, ?, ?)", [
      e.id,
      e.at,
      e.kind,
      JSON.stringify(e.data),
    ]);
  for (const m of input.messages)
    raw.run(
      `INSERT INTO messages (id, type, from_addr, to_addr, text, created_at, message_kind)
       VALUES (?, 'message', ?, ?, ?, ?, ?)`,
      [m.id, m.from, m.to, m.text, m.at, m.label],
    );
  raw.close();
  return store;
}
