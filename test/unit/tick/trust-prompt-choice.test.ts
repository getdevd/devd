/** The audit answers "Yes" on the trust prompt: Enter only with the marker on "Yes". */
import { beforeEach, describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { resetTrustPromptMemory } from "../../../src/tick/trust-prompt.ts";
import { ENG, TL, triageWorld } from "../../helpers/triage-world.ts";

beforeEach(resetTrustPromptMemory);

const EM = "00000000-0000-4000-8000-0000000000b1";

const screen = (marker: "yes" | "no" | "none", folder: string | null): string =>
  [
    "",
    ...(folder === null ? [] : [" Accessing workspace:", "", ` ${folder}`, ""]),
    " Quick safety check: Is this a project you created or one you trust?",
    "",
    ` ${marker === "no" ? "❯" : " "} No, exit`,
    ` ${marker === "yes" ? "❯" : " "} Yes, I trust this folder`,
    "",
    " Enter to confirm · Esc to cancel",
    "",
  ].join("\n");

const OLD = "❯ 1. Yes, I trust this folder\n  2. No, exit\n  Enter to confirm\n";

type Role = "engineer" | "tl" | "em";
const IDS: Record<Role, string> = { engineer: ENG, tl: TL, em: EM };

/** A world whose pane follows the keys: Down moves the marker to "Yes" unless `stuck`. */
function world(role: Role, opts: { stuck?: boolean } = {}) {
  const w = triageWorld();
  const id = IDS[role];
  w.session(id, role, role === "engineer" ? "A-1" : null);
  const cwd = w.store.getSession(id)?.cwd ?? "";
  const sent: string[] = [];
  w.runner.sendKeys = async (_ref, key) => {
    sent.push(String(key));
    const cur = w.panes.get(id) ?? "";
    if (key === "Down" && opts.stuck !== true)
      w.panes.set(id, cur.replace("❯ No", "  No").replace("  Yes", "❯ Yes"));
    return ok(undefined);
  };
  return { w, id, cwd, sent };
}

const ROLES: Role[] = ["engineer", "tl", "em"];
for (const role of ROLES) {
  describe(`a ${role} pane`, () => {
    test("with No selected: Down, a read, then Enter", async () => {
      const { w, id, cwd, sent } = world(role);
      w.panes.set(id, screen("no", cwd));
      await w.pass();
      expect(sent).toEqual(["Down", "Enter"]);
      expect(w.store.eventsOfKind("tick.trust-prompt-cleared")).toHaveLength(1);
    });

    test("with Yes selected: only Enter", async () => {
      const { w, id, cwd, sent } = world(role);
      w.panes.set(id, screen("yes", cwd));
      await w.pass();
      expect(sent).toEqual(["Enter"]);
    });

    test("the old numbered form: only Enter", async () => {
      const { w, id, sent } = world(role);
      w.panes.set(id, OLD);
      await w.pass();
      expect(sent).toEqual(["Enter"]);
    });

    test("the marker does not move: no Enter", async () => {
      const { w, id, cwd, sent } = world(role, { stuck: true });
      w.panes.set(id, screen("no", cwd));
      await w.pass();
      expect(sent).toEqual(["Down"]);
      expect(w.store.eventsOfKind("tick.trust-prompt-cleared")).toHaveLength(0);
    });

    test("no readable marker: no key", async () => {
      const { w, id, cwd, sent } = world(role);
      w.panes.set(id, screen("none", cwd));
      await w.pass();
      expect(sent).toEqual([]);
    });

    test("another folder: no key", async () => {
      const { w, id, sent } = world(role);
      w.panes.set(id, screen("yes", "/some/other/folder"));
      await w.pass();
      expect(sent).toEqual([]);
    });
  });
}
