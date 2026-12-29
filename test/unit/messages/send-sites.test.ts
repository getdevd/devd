/**
 * Every send site of devd's code, run against a real in-memory store: each test names the site the
 * source search finds, runs it, and asserts the stored kind, the stored recipient and whether the
 * row is pending or a record. The last test fails when the source search finds a site that has no
 * test here.
 */
import { describe, expect, test } from "bun:test";
import { MESSAGE_KINDS } from "../../../src/core/message-kinds.ts";
import { findSendSites, findUnnamedSends } from "../../helpers/send-scan.ts";
import { CARD_SITES } from "../../helpers/send-sites/card-sites.ts";
import { CLI_SITES } from "../../helpers/send-sites/cli-sites.ts";
import { CONFIG_SITES } from "../../helpers/send-sites/config-sites.ts";
import { CORE_SITES } from "../../helpers/send-sites/core-sites.ts";
import { FINISH_SITES } from "../../helpers/send-sites/finish-sites.ts";
import { GROOM_SITES } from "../../helpers/send-sites/groom-sites.ts";
import { rowsAfter, type Site } from "../../helpers/send-sites/kit.ts";
import { MISC_SITES } from "../../helpers/send-sites/misc-sites.ts";
import { ORPHAN_SITES } from "../../helpers/send-sites/orphan-sites.ts";
import { POLL_SITES } from "../../helpers/send-sites/poll-sites.ts";
import { PREFLIGHT_SITES } from "../../helpers/send-sites/preflight-sites.ts";
import { RELEASE_SITES } from "../../helpers/send-sites/release-sites.ts";
import { REPAIR_SITES } from "../../helpers/send-sites/repair-sites.ts";
import { RETRO_SITES } from "../../helpers/send-sites/retro-sites.ts";
import { SESSIONS_SITES } from "../../helpers/send-sites/sessions-sites.ts";
import { SPEC_SITES } from "../../helpers/send-sites/spec-sites.ts";
import { STORE_SITES } from "../../helpers/send-sites/store-sites.ts";
import { TICK_SITES } from "../../helpers/send-sites/tick-sites.ts";
import { VERIFY_SITES } from "../../helpers/send-sites/verify-sites.ts";
import { WAITING_SITES } from "../../helpers/send-sites/waiting-sites.ts";

const SITES: readonly Site[] = [
  ...STORE_SITES,
  ...TICK_SITES,
  ...WAITING_SITES,
  ...FINISH_SITES,
  ...ORPHAN_SITES,
  ...PREFLIGHT_SITES,
  ...VERIFY_SITES,
  ...CORE_SITES,
  ...POLL_SITES,
  ...SESSIONS_SITES,
  ...MISC_SITES,
  ...CONFIG_SITES,
  ...RELEASE_SITES,
  ...SPEC_SITES,
  ...CLI_SITES,
  ...CARD_SITES,
  ...GROOM_SITES,
  ...RETRO_SITES,
  ...REPAIR_SITES,
];

describe("each send site stores the kind, the recipient and the state of its row", () => {
  for (const site of SITES) {
    test(site.id, async () => {
      const ran = await site.run();
      const stored = rowsAfter(ran.store, ran.after).filter(
        (r) =>
          site.only === undefined ||
          (typeof site.only === "string" ? r.kind === site.only : site.only.includes(r.kind ?? "")),
      );
      expect(stored).toEqual([...site.rows]);
    });
  }
});

/** Sites whose kind the source search cannot read: the kind is computed, or the row is raw SQL. */
const COMPUTED = new Set([
  "core/store.ts:recordSessionExit:engineer-ended-done",
  "core/store.ts:recordSessionExit:engineer-ended-other",
  "core/store.ts:recordSessionExit:engineer-ended-blocked",
  "core/store.ts:storeAutoReply:ask-auto-answered",
  "core/store.ts:answerMessage:session-answer",
  "tick/retro.ts:closeProblem:retro-no-fix,retro-no-project,retro-start-ask",
  "tick/audit.ts:deliver",
]);

/**
 * The send calls that name no kind. A forwarder passes the kind of its caller, and that caller is a
 * site above; a computed call is one of the COMPUTED sites above. A new call here fails the test, so
 * a new send that hides its kind cannot go unreviewed.
 */
const UNNAMED = [
  "cli/done.ts:storeAsk",
  "cli/messages.ts:pushToOwner",
  "cli/messages.ts:storeSend",
  "cli/messages.ts:storeSend#2",
  "cli/tick.ts:tickPass",
  "core/alarm.ts:sendAlarm",
  "core/store.ts:addDevdMessage",
  "core/store.ts:addMessageWithEvent",
  "core/store.ts:pushToOwner",
  "core/store.ts:pushToOwner#2",
  "core/store.ts:recordSessionExit",
  "core/store.ts:sendOnce",
  "core/store.ts:supersedeDigest",
  "poll/memory-check.ts:decideLow",
  "poll/memory-check.ts:decideOom",
  "poll/poll.ts:copyAnswers",
  "tick/audit.ts:deliver",
  "tick/escalate.ts:notify",
  "tick/finish.ts:tellTl",
  "tick/milestone-set.ts:tellOnce",
  "tick/orphan-vms.ts:tellOnce",
  "tick/preflight.ts:noteOnce",
  "tick/retro.ts:closeProblem",
  "tick/tell-em.ts:tellEm",
  "tick/tl-restart.ts:tellEm",
];

describe("the source search and the tests agree", () => {
  test("every send site the search finds has a test, and every test names a site", () => {
    const found = new Set(findSendSites().map((s) => s.id));
    const tested = new Set(SITES.map((s) => s.id));
    expect([...found].filter((id) => !tested.has(id))).toEqual([]);
    expect([...tested].filter((id) => !found.has(id) && !COMPUTED.has(id))).toEqual([]);
    // A computed site has a test of its own: the search cannot read its kind, so the test names it.
    expect([...COMPUTED].filter((id) => !tested.has(id))).toEqual([]);
    expect(tested.size).toBe(SITES.length);
  }, 60_000);

  test("no send site writes a kind that was split into one kind per role", () => {
    // The old name of decision-changed is the kind of its Engineer variant, so it is still written.
    const all: readonly string[] = MESSAGE_KINDS;
    const split = all.filter(
      (k) => k !== "decision-changed" && k !== "wait-cleared" && all.includes(`${k}-lead`),
    );
    expect(split.length).toBeGreaterThan(20);
    const written = findSendSites().flatMap((s) => s.kinds);
    expect(written.filter((k) => split.includes(k))).toEqual([]);
  }, 60_000);

  test("a send call that names no kind is a reviewed forwarder or a computed kind with its own test", () => {
    expect(findUnnamedSends()).toEqual([...UNNAMED].sort());
  }, 60_000);
});
