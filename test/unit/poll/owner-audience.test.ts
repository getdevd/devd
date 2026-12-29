import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { FakeOwnerTransport } from "../../helpers/fake-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The filter module, loaded inside the test so a base without it fails by assertion. */
async function filter() {
  const mod = await import("../../../src/poll/owner-audience.ts").catch(() => null);
  expect(mod?.plainText).toBeDefined();
  if (mod === null) throw new Error("unreachable");
  return mod;
}

describe("plain audience filter", () => {
  test("a curl command line is removed", async () => {
    const { plainText } = await filter();
    const text = "Please check the status.\ncurl https://example.test/x -H 'a: b'\nThen reply.";
    const out = plainText(text);
    expect(out).not.toContain("curl");
    expect(out).not.toContain("example.test");
    expect(out).toBe("Please check the status.\nThen reply.");
    const inline = plainText("Run curl https://example.test/x to see it.");
    expect(inline).not.toContain("curl");
    expect(inline).not.toContain("example.test");
  });

  test("a bare branch name is removed", async () => {
    const { plainText } = await filter();
    // No card id in the name, so only the branch filter can remove it.
    expect(plainText("The work is on devd/fix-x and is ready.")).toBe(
      "The work is on and is ready.",
    );
    expect(plainText("The work is on devd/MOX-1234-x and is ready.")).toBe(
      "The work is on and is ready.",
    );
  });

  test("card internals: card ids, criteria text, branch and worktree names, paths, commands", async () => {
    const { plainText } = await filter();
    const text = [
      "RELEASE: MOX-2413 needs your yes before the release.",
      "Acceptance criteria:",
      "1. [unit] An OwnerTransport interface in src/poll",
      "Branch devd/MOX-2413 in worktree /home/me/devd/.devd/worktrees/MOX-2413 is ready.",
      "The change is in src/poll/owner-push.ts and `test/unit/x.test.ts`.",
      "Run `devd verify --card MOX-2413` to check it.",
      "$ devd ship MOX-2413 --follow",
      "devd review --card MOX-2413",
    ].join("\n");
    expect(plainText(text)).toBe(
      [
        "RELEASE: needs your yes before the release.",
        "Branch in is ready.",
        "The change is in and.",
        "Run to check it.",
      ].join("\n"),
    );
  });

  test("pane text: fenced captures, labelled lines and terminal frames", async () => {
    const { plainText } = await filter();
    const text = [
      "BLOCKED: the key is missing.",
      "```",
      "❯ run the tests",
      "error: no key",
      "```",
      "pane: still waiting for input",
      "│ Do you want to proceed? │",
      "",
      "Please set the key.",
    ].join("\n");
    expect(plainText(text)).toBe("BLOCKED: the key is missing.\n\nPlease set the key.");
  });

  test("escalation chains: forward history between the roles", async () => {
    const { plainText } = await filter();
    const text = [
      "RELEASE: do you approve the 50 USD trial?",
      "Chain: TL → EM → owner",
      "The TL ask 21 was forwarded by the EM.",
      "Escalated from the engineer through the TL.",
    ].join("\n");
    expect(plainText(text)).toBe("RELEASE: do you approve the 50 USD trial?");
  });

  test("inline commands, other branch names and unlabelled captures are stripped", async () => {
    const { plainText } = await filter();
    const text = [
      "BLOCKED: after git rebase origin/main and bun run test:gate the work on feature/billing-fix stalled.",
      "Then devd verify --card MOX-77 failed once.",
      "\u001b[31mfatal\u001b[0m",
      "    at run (file.js:1)",
      "Please approve the 50 USD trial.",
    ].join("\n");
    const out = plainText(text);
    expect(out).toBe(
      "BLOCKED: after and the work on stalled.\nThen failed once.\nPlease approve the 50 USD trial.",
    );
  });

  test("a fenced block goes whole, whatever its length", async () => {
    const { plainText } = await filter();
    const text =
      "RELEASE: please answer.\n```\nsome quoted output\n```\nApprove 50 USD: yes or no?";
    expect(plainText(text)).toBe("RELEASE: please answer.\nApprove 50 USD: yes or no?");
  });

  test("a text with nothing else left says so, and a plain text passes unchanged", async () => {
    const { plainText, PLAIN_EMPTY } = await filter();
    expect(plainText("MOX-1\nsrc/a.ts")).toBe(PLAIN_EMPTY);
    expect(plainText("RELEASE: approve the 50 USD plan? Yes or no.")).toBe(
      "RELEASE: approve the 50 USD plan? Yes or no.",
    );
  });

  test("full audience, the default, changes nothing", async () => {
    const { forAudience } = await filter();
    const text = "RELEASE: MOX-1 in src/a.ts";
    expect(forAudience({}, text)).toBe(text);
    expect(forAudience({ owner: { audience: "full" } }, text)).toBe(text);
    expect(forAudience({ owner: { audience: "plain" } }, text)).toBe("RELEASE: in");
  });
});

/** A store with a running EM and a fake transport; `push` runs the push stage with the audience. */
async function owner(audience: "plain" | "full" = "plain") {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  mkdirSync(join(dir, "locks"));
  store.insertSession({
    session_id: "em1",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: clock.now(),
  });
  const transport = new FakeOwnerTransport();
  const push = () =>
    pushOwnerMessages({
      store,
      clock,
      config: { owner: { audience } },
      env: {},
      transport,
      lockDir: join(dir, "locks"),
      warn: () => {},
      maxText: Number.POSITIVE_INFINITY,
    });
  await push();
  return { store, transport, push };
}

describe("plain audience on the way out", () => {
  test("the transport gets the plain text and the store keeps the full text", async () => {
    const w = await owner();
    const full = "RELEASE: MOX-2413 needs a yes; see src/poll/owner-push.ts";
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: full,
    });
    await w.push();
    expect(w.transport.sent.map((s) => s.item.text)).toEqual(["RELEASE: needs a yes; see"]);
    expect(w.store.getMessage(id)?.text).toBe(full);
  });

  test("the full audience sends the text as it is", async () => {
    const w = await owner("full");
    const full = "RELEASE: MOX-2413 needs a yes; see src/poll/owner-push.ts";
    w.store.addMessage({ kind: "session-ask", type: "ask", from: "em", to: "owner", text: full });
    await w.push();
    expect(w.transport.sent.map((s) => s.item.text)).toEqual([full]);
  });

  test("a pane capture that spans the 4096 character split does not reach the owner", async () => {
    const w = await owner();
    const pane = Array.from({ length: 400 }, (_, i) => `line ${i} of the captured pane`).join("\n");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: `RELEASE: may we spend 50 USD?\n${"x".repeat(4000)}\n\`\`\`\n${pane}\n\`\`\`\nYes or no.`,
    });
    await w.push();
    const sent = w.transport.sent.map((s) => s.item.text).join("\n");
    expect(sent).not.toContain("captured pane");
    expect(sent).toContain("may we spend 50 USD?");
  });
});
