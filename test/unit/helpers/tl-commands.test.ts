import { describe, expect, test } from "bun:test";

const load = () => import("../../helpers/tl-commands.ts").catch(() => null);

const bash = (command: string, at = "2026-01-01T00:00:00.000Z") =>
  JSON.stringify({
    type: "assistant",
    timestamp: at,
    message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
  });

describe("the commands a TL ran, read from its transcript", () => {
  test("splits a Bash call at separators outside quotes and keeps quoted text whole", async () => {
    const mod = await load();
    expect(mod?.commandsOf).toBeDefined();
    expect(
      mod?.commandsOf(
        `devd ack 3 && devd ask owner "T-1 ended; why: 'x'" ; echo hi | devd sessions --json\ndevd tell eng:T-1 'a && b'`,
      ),
    ).toEqual([
      ["devd", "ack", "3"],
      ["devd", "ask", "owner", "T-1 ended; why: 'x'"],
      ["echo", "hi"],
      ["devd", "sessions", "--json"],
      ["devd", "tell", "eng:T-1", "a && b"],
    ]);
  });

  test("takes only the devd commands of Bash calls, in order, with the line's time", async () => {
    const mod = await load();
    expect(mod?.devdCommands).toBeDefined();
    const other = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Read", input: { command: "devd x" } }] },
    });
    const mixed = JSON.stringify({
      type: "assistant",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", name: "Bash", input: { command: "devd card list --ready" } },
        ],
      },
    });
    const user = JSON.stringify({ type: "user", message: { content: "devd inbox" } });
    const ran = mod?.devdCommands(
      [
        bash("devd inbox; ls"),
        mixed,
        other,
        user,
        bash("devd sessions --json", "2026-01-01T00:00:05.000Z"),
      ].join("\n"),
    );
    expect(ran?.map((r) => r.words.join(" "))).toEqual([
      "devd inbox",
      "devd card list --ready",
      "devd sessions --json",
    ]);
    expect(ran?.[2]?.at).toBe(Date.parse("2026-01-01T00:00:05.000Z"));
  });

  test("a missing expected command, one out of order and a forbidden one each fail", async () => {
    const mod = await load();
    expect(mod?.judge).toBeDefined();
    const check = (name: string) => ({
      name,
      test: (w: readonly string[]) => w.join(" ").startsWith(name),
    });
    const ran = [
      { words: ["devd", "ask", "owner", "q"], at: 1 },
      { words: ["devd", "sessions", "--json"], at: 2 },
    ];
    expect(
      mod?.judge(ran, {
        expected: [check("devd sessions"), check("devd ask owner"), check("devd card")],
        forbidden: [],
      }),
    ).toEqual(["out of order: devd ask owner", "missing: devd card"]);
    expect(
      mod?.judge(ran, { expected: [check("devd sessions")], forbidden: [check("devd ask")] }),
    ).toEqual(["forbidden devd ask: devd ask owner q"]);
    expect(
      mod?.judge(ran, {
        expected: [check("devd ask owner"), check("devd sessions")],
        forbidden: [check("devd ask")],
      }),
    ).toEqual([]);
  });
});
