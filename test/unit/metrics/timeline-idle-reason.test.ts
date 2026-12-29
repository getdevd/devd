import { expect, test } from "bun:test";
import type { TimelineEvent } from "../../../src/metrics/timeline.ts";
import { buildTimeline } from "../../../src/metrics/timeline.ts";

const NOW = 10_000_000;
let n = 1;
const ev = (at: number, kind: string, data: Record<string, unknown>): TimelineEvent => ({
  id: n++,
  at,
  kind,
  data,
});

test("each idle span carries its reason; an event with no reason reads as message", async () => {
  const { renderText } = await import("../../../src/cli/metrics-timeline.ts");
  expect(renderText).toBeDefined();
  const t = buildTimeline({
    events: [
      ev(NOW - 900, "session.idle", { session: "eng:A-1", reason: "gate" }),
      ev(NOW - 800, "session.active", { session: "eng:A-1" }),
      ev(NOW - 700, "session.idle", { session: "eng:A-1", reason: "review" }),
      ev(NOW - 600, "session.active", { session: "eng:A-1" }),
      ev(NOW - 500, "session.idle", { session: "eng:A-1", reason: "message" }),
      ev(NOW - 400, "session.active", { session: "eng:A-1" }),
      ev(NOW - 300, "session.idle", { session: "eng:A-1" }),
    ],
    now: NOW,
    windowMs: 1_000_000,
    engineerCap: 4,
  });
  expect(t.idle_spans?.map((s) => s.reason)).toEqual(["gate", "review", "message", "message"]);
  const text = renderText(t)
    .split("\n")
    .filter((l) => l.startsWith("idle "));
  expect(text.map((l) => l.split("reason ")[1])).toEqual(["gate", "review", "message", "message"]);
});
