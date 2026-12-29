/** The fixture of the slow-loop measures: 2 days of plain rows ending at `end`, as JSON-like data. */
import type { SlowLoopInput, SlowMessage } from "../../../src/metrics/slow-loop.ts";

const HOUR = 3_600_000;

type Row = SlowMessage & { acked_at: number | null };
let nextId = 1;
function msg(p: Partial<Row> & Pick<Row, "from" | "to" | "at">): Row {
  return {
    id: nextId++,
    type: "message",
    reply_to: null,
    card: null,
    klass: null,
    acked_at: null,
    ...p,
  };
}

const sessions = [
  { session_id: "s-tl", name: "tl:p", role: "tl", card_id: null, project: "p" },
  { session_id: "s-em", name: "em", role: "em", card_id: null, project: null },
  { session_id: "s-e1", name: "eng:C-1", role: "engineer", card_id: "C-1", project: "p" },
];
const turn = (session_id: string, at: number, input: number) => ({
  session_id,
  at,
  input,
  cache_read: 0,
  cache_write: 0,
  output: 0,
});

export function c1Input(end: number): SlowLoopInput {
  const at = (h: number) => end - h * HOUR;
  nextId = 1;
  const messages: Row[] = [];
  // A chain on C-9: Engineer to TL, TL to EM, EM to owner; the TL relays within 10 minutes.
  messages.push(msg({ from: "eng:C-9", to: "tl:p", type: "ask", card: "C-9", at: at(5) }));
  messages.push(msg({ from: "tl:p", to: "em", type: "ask", card: "C-9", at: at(5) + 600_000 }));
  messages.push(msg({ from: "em", to: "owner", type: "ask", card: "C-9", at: at(4) }));
  // An answered ask on C-8.
  const ask = msg({ from: "eng:C-8", to: "tl:p", type: "ask", card: "C-8", at: at(8) });
  messages.push(ask);
  messages.push(msg({ from: "tl:p", to: "eng:C-8", reply_to: ask.id, at: at(7) }));
  // 17 more asks from an Engineer to its TL, so that the hops have a base of 20.
  for (let i = 0; i < 17; i++) {
    messages.push(msg({ from: "eng:C-7", to: "tl:p", type: "ask", card: "C-7", at: at(6) }));
  }
  // 20 messages for the owner (the ask above is one more), 4 of them decisions.
  for (let i = 0; i < 20; i++) {
    messages.push(
      msg({ from: "em", to: "owner", klass: i < 4 ? "owner-decision" : "record", at: at(3) }),
    );
  }
  return {
    messages,
    sessions,
    turns: [
      ...Array.from({ length: 20 }, (_, i) => turn("s-tl", at(i + 1), 1000)),
      ...Array.from({ length: 20 }, (_, i) => turn("s-e1", at(i + 1), i < 4 ? 200_000 : 1000)),
    ],
    wakes: Array.from({ length: 20 }, (_, i) => ({
      at: at(i + 1),
      session: "tl:p",
      cause: i < 3 ? "none" : "message",
    })),
  };
}
