/** The answer controls of the digest page, and the rule for a pasted `My answers` text. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  addOwnerNeed,
  answerNeedsFromOwnerText,
  meetOwnerNeedByPrompt,
  unmetOwnerNeeds,
} from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { collectPage, renderPage } from "../../../src/tick/digest-page.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const need = (store: Store, card: string, what: string) =>
  addOwnerNeed(store, { card, what, env: null, machine: "hq", project: "p", by: `eng:${card}` });

/** The page of a rig that holds the given needs and requests, as HTML. */
function pageOf(fill: (store: Store) => void): string {
  const r = cosRig({});
  fill(r.store);
  r.clock.advance(60_000);
  return renderPage(collectPage(r.store, r.readConfig(), {}, r.clock.now(), T0 - 1));
}

const long = `${"Which plan do we pick for the scratch run? ".repeat(6)}\nsecond line`;

describe("answer controls of the page", () => {
  test("a need shows its options as radio buttons, the first recommended, none selected", () => {
    const html = pageOf((s) => {
      need(s, "A-1", `${long}\nOption: plan <script>x</script>\nOption: plan b`);
    });
    const radios = [...html.matchAll(/<input type="radio"[^>]*>[^<]*/g)].map((m) => m[0]);
    expect(radios).toHaveLength(2);
    expect(html).toContain("(recommended)");
    expect(html.indexOf("(recommended)")).toBeLessThan(html.indexOf("plan b"));
    expect(html).not.toContain("checked=");
    expect(html).not.toContain("Option:");
    expect(html).not.toContain("<script>x");
    expect(html).toContain("plan &#60;script&#62;x&#60;/script&#62;");
    expect(html).toContain('class="detail"');
    expect(html).toContain("Copy all answers");
    expect(html).toContain("My answers");
  });

  test("a request with no option shows a text box and no radio button; the page names no host", () => {
    const html = pageOf((s) => {
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em1",
        to: "owner",
        text: "BLOCKED: pick a plan",
      });
    });
    expect(html).toContain('data-kind="request"');
    expect(html).toContain('class="detail"');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain("http");
  });
});

describe("a pasted answer text", () => {
  const clock = new FakeClock(T0);
  const open = () => {
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    return opened.value;
  };

  test("a text that starts with `My answers` meets no need; the same text without it does", () => {
    const s = open();
    need(s, "A-1", "the key");
    answerNeedsFromOwnerText(s, "My answers\nneed 1: the key | A-1 yes");
    expect(unmetOwnerNeeds(s)).toHaveLength(1);
    answerNeedsFromOwnerText(s, "A-1 yes");
    expect(unmetOwnerNeeds(s)).toHaveLength(0);
  });

  test("one prompt meets a second need only when it names `need <id>`", () => {
    const s = open();
    s.insertSession({
      session_id: "em1",
      name: "em1",
      role: "em",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "em1",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    const a = need(s, "A-1", "first");
    const b = need(s, "B-2", "second");
    const c = need(s, "C-3", "third");
    const prompt = (text: string, uid: string) => {
      const res = s.recordOwnerPrompt(
        { uid, session_id: "em1", role: "em", project: "p", card_id: null, text },
        () => ({ capture: true, retention_days: 30 }),
      );
      if (res.prompt_id === undefined) throw new Error("not stored");
      return res.prompt_id;
    };
    clock.advance(1000);
    const p = prompt(`need ${a}: yes\nneed ${b}: yes`, "u1");
    expect(meetOwnerNeedByPrompt(s, a, "em1", p)).toBeNull();
    expect(meetOwnerNeedByPrompt(s, b, "em1", p)).toBeNull();
    expect(meetOwnerNeedByPrompt(s, c, "em1", p)).not.toBeNull();
    expect(unmetOwnerNeeds(s).map((n) => n.id)).toEqual([c]);
  });
});
