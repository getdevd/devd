import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageRow } from "../../../src/core/store.ts";

const SRC = join(import.meta.dir, "../../../src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/** The text of a source file without the `MIGRATIONS` array, which names the old columns. */
function withoutMigrations(text: string): string {
  const start = text.indexOf("export const MIGRATIONS");
  if (start < 0) return text;
  const end = text.indexOf("\n];\n", start);
  return text.slice(0, start) + text.slice(end + 4);
}

// A best-effort scan of literal SQL and source text. It covers the query shapes in the repo today.
// It does not promise to catch SQL that is built at run time.
const OLD_NAMES: readonly [string, RegExp][] = [
  ["in_reply_to", /in_reply_to/],
  ["the answer kind", /['"]answer['"]\s*\)?\s*\.parse|kind:\s*['"]answer['"]/],
  ["a read of kind on a message", /\b(m|ask|answer|msg|message)\??\.kind\b/],
  [
    "a message kind compared to tell, ask or answer",
    /\bkind\s*(===|!==|=|IN)\s*\(?\s*['"](tell|ask|answer)['"]/,
  ],
  [
    "the kind column in SQL on messages",
    /\b(?:FROM|INTO|UPDATE|JOIN)\s+messages\b[^`;]*?(?<![\w.])kind\b/i,
  ],
  ["a qualified kind on the unaliased messages table", /\bmessages[["'\]]?\.[["'\]]?kind\b/i],
  [
    "a qualified kind on an aliased messages table",
    /\b(?:FROM|INTO|UPDATE|JOIN)\s+messages\s+(?:AS\s+)?[["'\]]?(?!(?:ON|WHERE|JOIN|SET|LEFT|RIGHT|INNER|ORDER|GROUP|LIMIT|AND|VALUES|SELECT)\b)(\w+)[["'\]]?\s[^`;]*?[["'\]]?\b\1[["'\]]?\.[["'\]]?kind\b/i,
  ],
  [
    "kind selected from messages",
    /\bSELECT\b[^;`]*(?<![\w.])[["'\]]?kind\b[^;`]*\bFROM\s+messages\b/i,
  ],
  [
    "a qualified kind selected from an aliased messages table",
    /\bSELECT\b[^;`]*?[["'\]]?\b(\w+)[["'\]]?\.[["'\]]?kind\b[^;`]*\b(?:FROM|JOIN)\s+messages\s+(?:AS\s+)?[["'\]]?\1[["'\]]?(?!\w)/i,
  ],
  ["a bracket read of kind", /\b[a-z]\w*\[\s*['"]kind['"]\s*\]/],
  ["a message kind field", /\bkind:\s*['"](tell|ask)['"]/],
];

describe("old message fields", () => {
  test("best-effort scan of literal text: no source file outside the migrations names kind, answer or in_reply_to", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((f) => {
      const text = withoutMigrations(readFileSync(f, "utf8"));
      return OLD_NAMES.filter(([, re]) => re.test(text)).map(([what]) => `${f}: ${what}`);
    });
    expect(hits).toEqual([]);
  });

  test.each([
    'const x = "SELECT in_reply_to";',
    "const k = m.kind;",
    'const k = row["kind"];',
    "if (ask?.kind) return;",
    'db.query("SELECT kind FROM messages");',
    'db.query("SELECT * FROM messages WHERE kind IN (1)");',
    'db.query("SELECT m.kind FROM messages m");',
    'db.query("SELECT x.kind FROM messages x");',
    'db.query("SELECT messages.kind FROM messages");',
    'db.query(\'SELECT "q"."kind" FROM events e JOIN messages "q" ON "q".id = e.id\');',
    'db.query("SELECT 1 FROM messages AS [q] WHERE [q].kind = 1");',
    'db.query(\'SELECT "q".kind FROM events e JOIN messages "q" ON "q".id = e.id\');',
    'db.query("SELECT q.kind FROM events e JOIN messages q ON q.id = e.id");',
    'db.query("SELECT 1 FROM events e JOIN messages AS q ON q.id = e.id WHERE q.kind = 1");',
    'store.addMessage({ kind: "tell" });',
    'if (x.kind === "answer") return;',
  ])("the check sees the old name in %s", (code) => {
    expect(OLD_NAMES.some(([, re]) => re.test(withoutMigrations(code)))).toBe(true);
  });

  test("the check ignores the kind column of another table in a join", () => {
    const code =
      "db.query(`SELECT e.at FROM events e JOIN messages m ON m.id = 1 WHERE e.kind = 'x' AND m.to_addr = 'a'`);";
    expect(OLD_NAMES.some(([, re]) => re.test(withoutMigrations(code)))).toBe(false);
  });

  test("the check skips the MIGRATIONS array", () => {
    const code = 'export const MIGRATIONS = [\n  { sql: "kind, in_reply_to" },\n];\nconst y = 1;';
    expect(OLD_NAMES.some(([, re]) => re.test(withoutMigrations(code)))).toBe(false);
  });
});

describe("the message row", () => {
  // A text scan cannot follow an alias. The row type itself closes that gap: with no such
  // field, tsc (part of `bun run lint`) rejects any typed read of it, whatever the variable is called.
  test("has no kind or in_reply_to field, and refuses a stored row that has one", () => {
    const keys = Object.keys(MessageRow.shape);
    expect(keys).toContain("type");
    expect(keys).toContain("reply_to");
    expect(keys).not.toContain("kind");
    expect(keys).not.toContain("in_reply_to");
    const row = {
      id: 1,
      type: "ask",
      from_addr: "a",
      to_addr: "b",
      text: "q",
      reply_to: null,
      created_at: 1,
      acked_at: null,
    };
    expect(MessageRow.safeParse(row).success).toBe(true);
    expect(MessageRow.safeParse({ ...row, kind: "ask" }).success).toBe(false);
    expect(MessageRow.safeParse({ ...row, in_reply_to: null }).success).toBe(false);
  });

  test("a typed read of kind on a row fails to compile", () => {
    const read = (m: MessageRow) => {
      // @ts-expect-error kind was removed from the row
      return m.kind;
    };
    expect(read).toBeDefined();
  });
});

describe("reads of kind in files that handle messages", () => {
  // Deny by default, so an alias or an untyped value is caught: in a file that uses the
  // message store, a read of `.kind` is flagged unless its receiver is a known non-message.
  const MESSAGE_FILE =
    /\b(messagesOf|getMessage|pendingMessages|ownerMessagesAfter|answerTo|addMessage|MessageRow)\b/;
  const OTHER_KINDS = new Set([
    "error",
    "e",
    "file",
    "newest",
    "outcome",
    "value",
    "input",
    "found",
    "i",
    "r",
    "l",
    "last",
    "latest",
    "event",
    "recovery",
    "b",
    "need",
    "closing",
  ]);

  function strayKindReads(text: string): string[] {
    if (!MESSAGE_FILE.test(text)) return [];
    const hits: string[] = [];
    for (const m of text.matchAll(/([A-Za-z_]\w*|\))\??\.kind\b/g)) {
      if (!OTHER_KINDS.has(m[1] ?? "")) hits.push(m[0]);
    }
    return hits;
  }

  test("catches an alias and an untyped value, and lets an error kind through", () => {
    const head = "store.messagesOf([]);\n";
    expect(strayKindReads(`${head}const a = row.kind;`)).toEqual(["row.kind"]);
    expect(strayKindReads(`${head}const a = JSON.parse(t).kind;`)).toEqual([").kind"]);
    expect(strayKindReads(`${head}if (res.error.kind === "x") return;`)).toEqual([]);
    expect(strayKindReads("const a = row.kind;")).toEqual([]);
  });

  test("no src file that handles messages reads kind from anything else", () => {
    const hits = sourceFiles(SRC).flatMap((f) =>
      strayKindReads(withoutMigrations(readFileSync(f, "utf8"))).map((h) => `${f}: ${h}`),
    );
    expect(hits).toEqual([]);
  });
});
