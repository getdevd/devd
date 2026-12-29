import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type CardClass, Store } from "../../../src/core/store.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { A, claudeArgv, type Entry, world } from "../../helpers/launch-model.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each git child of a start has a 0.5 s deadline (set by the world helper).
setDefaultTimeout(130_000);

const CARD = "A-1";
const MODELS = {
  engineer: {
    default: "m-default",
    feature: { small: "m-small", medium: "m-mid", large: "m-big" },
  },
};

const text = (n: number) =>
  `## Goal\n\nx\n\n## Acceptance criteria\n\n${Array.from({ length: n }, (_, i) => `C${i + 1} | kind: unit | assert: c${i + 1}`).join("\n")}\n\n## Files\n\nx\n`;

function openStore(clock: SupervisedClock): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** The world helper's card A-1 as a card the store has not seen, or with the given class. */
async function launched(
  entry: Entry,
  models: unknown,
  criteria: number,
  existing?: CardClass | null,
) {
  const repo = await GitRepo.create({ "README.md": "one\n" });
  const w = await world(models, repo.dir, gitRunner, new SupervisedClock(1_000_000));
  // A base without these fails here by assertion.
  expect(w.tracker).toBeDefined();
  expect(typeof w.cli).toBe("function");
  w.withStore((s) => expect(typeof s.deleteUnspawnedCard).toBe("function"));
  w.tracker.put(CARD, "Todo", "C", text(criteria));
  w.withStore((s) => specPass(s, CARD, text(criteria)));
  w.withStore((s) => {
    const id = CardId.parse(CARD);
    s.deleteUnspawnedCard(id);
    if (existing !== undefined)
      s.insertCardIfMissing({
        card_id: id,
        repo: repo.dir,
        card_class: existing,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      });
  });
  const res =
    entry === "spawn"
      ? await w.launch("spawn", "engineer-1-3")
      : await w.cli(
          ["worker", "start"],
          JSON.stringify({
            attempt: "11111111-1111-4111-8111-111111111111",
            card: CARD,
            project: "P",
            repo_path: repo.dir,
            brief: "go",
            card_text: { connection: "one", title: "t", description: text(criteria) },
          }),
        );
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const argv = claudeArgv(w.launches);
  const segment = w.withStore((s) => s.listSessions().flatMap((r) => s.listSegments(r.session_id)));
  return {
    model: argv[argv.indexOf("--model") + 1],
    segmentModel: segment.at(-1)?.model,
    cls: w.withStore((s) => s.getCard(CardId.parse(CARD))?.card_class),
  };
}

const ENTRIES: readonly Entry[] = ["spawn", "worker"];

describe("an Engineer start sets the card class from the saved text", () => {
  for (const entry of ENTRIES) {
    test(`${entry}: 5 criteria and no card row give class 4-10 and the medium model in the argv and the segment`, async () => {
      expect(await launched(entry, MODELS, 5)).toEqual({
        model: "m-mid",
        segmentModel: "m-mid",
        cls: "4-10",
      });
    });

    // The spawn command refuses a card with no criteria, so only the worker start reaches it.
    test.skipIf(entry === "spawn")(
      `${entry}: 0 criteria launch the small model and store no class`,
      async () => {
        expect(await launched(entry, MODELS, 0)).toEqual({
          model: "m-small",
          segmentModel: "m-small",
          cls: null,
        });
      },
    );

    test.skipIf(entry === "spawn")(
      `${entry}: 0 criteria and no models launch with claude_model`,
      async () => {
        expect(await launched(entry, undefined, 0)).toEqual({
          model: A,
          segmentModel: A,
          cls: null,
        });
      },
    );

    test(`${entry}: a row with a null class gets the class of the text`, async () => {
      expect(await launched(entry, MODELS, 5, null)).toEqual({
        model: "m-mid",
        segmentModel: "m-mid",
        cls: "4-10",
      });
    });

    test(`${entry}: a stored class 1-3 is kept, and the model follows the text size`, async () => {
      expect(await launched(entry, MODELS, 12, "1-3")).toEqual({
        model: "m-big",
        segmentModel: "m-big",
        cls: "1-3",
      });
    });
  }
});

describe("spawn sets the card class from the saved text (remote start)", () => {
  const ssh = { host: "h", user: "u", key: "/k" };
  async function remote(criteria: number, existing?: CardClass | null) {
    const clock = new SupervisedClock(0);
    const store = openStore(clock);
    const card = LinearId.parse("MOX-9");
    if (existing !== undefined)
      store.insertCardIfMissing({
        card_id: CardId.parse(card),
        repo: "/hq/repo",
        card_class: existing,
        spawn_time: 1,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      });
    const deps: SpawnDeps = {
      store,
      runner: new StubRunner(),
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
      machines: { a: { slots: 1, ssh, repos: { p1: ["/r/a"] } } },
      transport: fakeTransport([
        { machine: "a", argv: ["devd", "--version"], result: ran(0, TEST_VERSION) },
      ]),
      version: TEST_VERSION,
      worker: fakeWorker([(req) => startedReply({ session_id: req.attempt })]),
    };
    const res = await spawnSession(
      {
        target: { role: "engineer", card },
        prompt: undefined,
        makeBrief: async () => {
          store.saveCardText({
            card_id: card,
            connection: "c",
            title: "t",
            description: text(criteria),
            saved_at: 1,
          });
          return "brief";
        },
        cwd: "/hq/repo",
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      deps,
    );
    expect(res.ok).toBe(true);
    return store.getCard(CardId.parse(card))?.card_class;
  }

  test("5 criteria, no card row: class 4-10", async () => {
    expect(await remote(5)).toBe("4-10");
  });
  test("a null class is filled; a stored class is kept", async () => {
    expect(await remote(5, null)).toBe("4-10");
    expect(await remote(12, "1-3")).toBe("1-3");
  });
});
