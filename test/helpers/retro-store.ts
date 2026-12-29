import { Database } from "bun:sqlite";
import { FakeClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { EventData, SessionRole, Store } from "../../src/core/store.ts";
import type { RetroFixture } from "./retro-fixture.parser.ts";

/** The parts of devd the loader needs; the real run passes the ones of a built bundle. */
export type StoreLib = {
  readonly Store: typeof Store;
  readonly FakeClock: typeof FakeClock;
  readonly CardId: typeof CardId;
  readonly EventData: typeof EventData;
  readonly SessionRole: typeof SessionRole;
};

const SOURCE: StoreLib = { Store, FakeClock, CardId, EventData, SessionRole };

const YES: true = true;

/**
 * Loads the week of `fixture` into the store at `path`, as the store itself would have kept it:
 * sessions with their tokens and turns, cards, messages and events, each at its own time. The
 * sessions are stored with no actor, so the store logs no `session.start` of its own.
 */
export function loadRetroFixture(
  path: string,
  fixture: RetroFixture,
  lib: StoreLib = SOURCE,
): Store {
  const { Store, FakeClock, CardId, EventData, SessionRole } = lib;
  const { input } = fixture;
  const first = Math.min(
    ...input.events.map((e) => e.at),
    ...input.messages.map((m) => m.at),
    ...input.sessions.map((s) => s.started_at),
  );
  const clock = new FakeClock(first);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(`store: ${opened.error.kind}`);
  const store = opened.value;
  const raw = new Database(path);
  for (const s of input.sessions) {
    store.insertSession({
      session_id: s.session_id,
      name: s.session_id,
      role: SessionRole.parse(s.role),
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
    raw
      .query(
        `UPDATE sessions SET status = $status, input_tokens = $i, cache_read_tokens = $cr,
           cache_creation_tokens = $cc, output_tokens = $o WHERE session_id = $id`,
      )
      .run({
        id: s.session_id,
        status: s.status,
        i: s.tokens?.input ?? null,
        cr: s.tokens?.cache_read ?? null,
        cc: s.tokens?.cache_write ?? null,
        o: s.tokens?.output ?? null,
      });
  }
  for (const [card, repo] of Object.entries(input.cardRepos))
    store.upsertCard({
      card_id: CardId.parse(card),
      repo,
      card_class: null,
      spawn_time: null,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
  store.recordSegmentMessages(
    "T-1",
    input.turns.map((t, i) => ({
      id: `m${i}`,
      model: "m",
      at: t.at,
      usage: {
        input_tokens: t.input,
        cache_read_tokens: t.cache_read,
        cache_creation_tokens: t.cache_write,
        output_tokens: t.output,
      },
    })),
  );
  const timeline = [
    ...input.events.map((e) => ({
      at: e.at,
      run: () => store.appendEvent(e.kind, EventData.parse(e.data)),
    })),
    ...input.messages.map((m) => ({
      at: m.at,
      run: () =>
        m.tag === null
          ? store.addMessage({
              kind: "session-tell",
              type: "message",
              from: m.from,
              to: m.to,
              text: "x",
            })
          : store.addDevdMessage({
              type: "message",
              from: m.from,
              to: m.to,
              text: "x",
              // A kind that names no recipient role: the fixture addresses messages freely.
              kind: "wait-ended",
            }),
    })),
  ].sort((a, b) => a.at - b.at);
  for (const step of timeline) {
    clock.advance(step.at - clock.now());
    step.run();
  }
  clock.advance(fixture.end - clock.now());
  raw.close();
  return store;
}
