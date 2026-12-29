import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCalls, setup } from "../../helpers/followup-file.ts";

const URL = "https://example.test/A-1";

function withFile(text: string) {
  const t = setup();
  const path = join(t.home, "body.md");
  writeFileSync(path, text);
  return { t, path };
}

/** The follow-up stayed open and unclaimed, and the tracker saw no card and no create. */
function untouched(t: ReturnType<typeof setup>) {
  expect(t.rows()[0]).toMatchObject({ status: "open", claim_token: null });
  expect(t.one.calls.some((c) => c.op === "card" || c.op === "createCard")).toBe(false);
}

describe("devd followup file --body-file and --title", () => {
  test("both flags: title and body come from the flags", async () => {
    const { t, path } = withFile("## Goal\nDo it.\n");
    t.seed("some text\nmore");
    const res = await t.file("1", "--body-file", path, "--title", "T");
    expect(res.code).toBe(0);
    expect(t.one.cards.get("FAKE-100")?.title).toBe("T");
    expect(t.one.descriptions.get("FAKE-100")).toBe(`## Goal\nDo it.\n\n\nSource: ${URL}`);
    expect(t.rows()[0]).toMatchObject({ status: "filed", filed_card: "FAKE-100" });
    expect(createCalls(t.one)).toBe(1);
  });

  test("--body-file alone keeps the titleOf title", async () => {
    const { t, path } = withFile("body");
    t.seed("  first line  \nsecond");
    expect((await t.file("1", "--body-file", path)).code).toBe(0);
    expect(t.one.cards.get("FAKE-100")?.title).toBe("first line");
    expect(t.one.descriptions.get("FAKE-100")).toBe(`body\n\nSource: ${URL}`);
  });

  test("--title alone keeps the follow-up text as the body", async () => {
    const t = setup();
    t.seed("text of it");
    expect((await t.file("1", "--title", "T")).code).toBe(0);
    expect(t.one.cards.get("FAKE-100")?.title).toBe("T");
    expect(t.one.descriptions.get("FAKE-100")).toBe(`text of it\n\nSource: ${URL}`);
  });

  test("without the flags the card is as before", async () => {
    const t = setup();
    t.seed("plain text");
    expect((await t.file("1")).code).toBe(0);
    expect(t.one.cards.get("FAKE-100")?.title).toBe("plain text");
    expect(t.one.descriptions.get("FAKE-100")).toBe(`plain text\n\nSource: ${URL}`);
  });

  test("a bad body file is a usage error; the follow-up stays open", async () => {
    const { t, path } = withFile("");
    t.seed("x");
    const dir = join(t.home, "adir");
    mkdirSync(dir);
    const blank = join(t.home, "blank.md");
    writeFileSync(blank, " \n\t\n");
    for (const p of [join(t.home, "missing.md"), dir, path, blank]) {
      expect((await t.file("1", "--body-file", p)).code).toBe(2);
      untouched(t);
    }
    const good = join(t.home, "good.md");
    writeFileSync(good, "body");
    const res = await t.cli(
      [
        "followup",
        "file",
        "1",
        "--body-file",
        good,
        "--project",
        "p1",
        "--type",
        "bug",
        "--priority",
        "medium",
      ],
      {
        readFile: () => {
          throw new Error("boom");
        },
      },
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain("boom");
    untouched(t);
  });

  test("a bad title is a usage error; 200 characters is accepted", async () => {
    const t = setup();
    t.seed("x");
    for (const title of ["", "a\nb", "a\rb", "a".repeat(201)]) {
      expect((await t.file("1", "--title", title)).code).toBe(2);
      untouched(t);
    }
    expect((await t.file("1", "--title", "a".repeat(200))).code).toBe(0);
    expect(t.one.cards.get("FAKE-100")?.title).toBe("a".repeat(200));
  });

  test("a failed createCard releases the claim", async () => {
    const { t, path } = withFile("body");
    t.seed("x");
    t.one.failOps.add("createCard");
    const res = await t.file("1", "--body-file", path, "--title", "T");
    expect(res.code).toBe(1);
    expect(t.rows()[0]).toMatchObject({ status: "open", claim_token: null });
  });

  test("a failed finish step names the created card and makes no second createCard", async () => {
    const { t, path } = withFile("body");
    t.seed("x");
    let open = () => {};
    t.one.createGate = new Promise<void>((r) => {
      open = r;
    });
    const run = t.file("1", "--body-file", path, "--title", "T");
    let res: Awaited<typeof run> | undefined;
    try {
      await Promise.race([t.one.waitForCalls("createCard", 1), run]);
      expect(t.rows()[0]?.status).toBe("filing");
      const db = new Database(join(t.home, ".devd", "devd.db"));
      try {
        db.run("UPDATE followups SET claim_token = 'other'");
      } finally {
        db.close();
      }
    } finally {
      open();
      res = await run;
    }
    expect(res.code).toBe(1);
    expect(res.err).toContain("card FAKE-100 was created");
    expect(res.err).toContain("may be a duplicate");
    expect(createCalls(t.one)).toBe(1);
  });
});
