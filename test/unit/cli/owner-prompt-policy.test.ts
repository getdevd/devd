import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HQ_SSH, homeWith, run } from "../../helpers/hq-world.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "66666666-6666-4666-8666-666666666666";
const TL2 = "77777777-7777-4777-8777-777777777777";
const ENG = "88888888-8888-4888-8888-888888888888";
const WORD = "quokkaplum";
const Any = z.record(z.string(), z.unknown());

const typed = (id: string, prompt: string) =>
  JSON.stringify({
    session_id: id,
    transcript_path: "/t.jsonl",
    cwd: "/w",
    permission_mode: "default",
    hook_event_name: "UserPromptSubmit",
    prompt,
  });

/** An HQ home with a TL, a second TL and an Engineer session; `config` is its config.json. */
class Hq {
  readonly home: string;
  readonly clock = new FakeClock(Date.UTC(2026, 0, 1));
  #uid = 0;

  constructor(config: object = {}) {
    this.home = homeWith(config);
    this.store((s) => {
      const add = (id: string, name: string, role: "tl" | "engineer", card: string | null) =>
        s.insertSession({
          session_id: id,
          name,
          role,
          card_id: card,
          project: "P",
          machine: "hq",
          runtime: "claude",
          handle: `h-${id}`,
          cwd: "/w",
          status: "running",
          started_at: 1,
          secret_hash: hashSessionSecret("s"),
        });
      add(TL, "tl:P", "tl", null);
      add(TL2, "tl:Q", "tl", null);
      add(ENG, "eng:A-1", "engineer", "A-1");
    });
  }

  get dbPath() {
    return join(this.home, ".devd", "devd.db");
  }

  goto(ms: number) {
    this.clock.advance(ms - this.clock.now());
  }

  setConfig(config: object) {
    writeFileSync(join(this.home, ".devd", "config.json"), JSON.stringify(config));
  }

  store<T>(body: (s: Store) => T): T {
    const opened = Store.open(this.dbPath, this.clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  }

  sql(q: string): z.infer<typeof Any>[] {
    const db = new Database(this.dbPath, { strict: true });
    try {
      return z.array(Any).parse(db.query(q).all());
    } finally {
      db.close();
    }
  }

  prompts = () => this.sql("SELECT * FROM owner_prompts ORDER BY id");
  events = (kind: string) => this.sql(`SELECT data FROM events WHERE kind = '${kind}' ORDER BY id`);

  /** A TL prompt through the real hook. */
  prompt(text: string, id = TL) {
    return run(["hook", "UserPromptSubmit"], {
      home: this.home,
      clock: this.clock,
      env: { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "s", DEVD_ROLE: "tl", DEVD_PROJECT: "P" },
      stdin: typed(id, text),
    });
  }

  /** A command on HQ as the owner (no session) unless `env` names one. */
  cmd(argv: string[], env: Record<string, string> = {}, stdin = "") {
    return run(argv, { home: this.home, clock: this.clock, env, stdin });
  }

  /** A command as the TL session `id`. */
  asTl(argv: string[], id = TL) {
    return this.cmd(argv, { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "s", DEVD_ROLE: "tl" });
  }

  insertPrompt(session: string, at: number) {
    this.store((s) =>
      s.recordOwnerPrompt(
        {
          uid: `u${this.#uid++}`,
          session_id: session,
          role: "tl",
          project: "P",
          card_id: null,
          text: `t${at}`,
        },
        () => ({ capture: true, retention_days: 90 }),
      ),
    );
  }
}

function filesHold(dir: string, word: string): boolean {
  return readdirSync(dir).some((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesHold(path, word) : readFileSync(path).includes(word);
  });
}

describe("capture off and on on HQ", () => {
  test("off: one event with no prompt_id and no row; on again: a row, no restart", async () => {
    const hq = new Hq();
    const off = await hq.cmd(["capture", "off"]);
    expect(off.code).toBe(0);
    expect(off.out).toBe("capture off, 0 rows\n");
    await hq.prompt(`first ${WORD}`);
    expect(hq.prompts()).toHaveLength(0);
    const ev = hq.events("owner_prompt");
    expect(ev).toHaveLength(1);
    expect(JSON.parse(String(ev[0]?.data))).not.toHaveProperty("prompt_id");
    await hq.cmd(["capture", "on"]);
    await hq.prompt("second");
    expect(hq.prompts()).toHaveLength(1);
    expect((await hq.cmd(["capture"])).out).toBe("capture on, 1 rows\n");
    expect(hq.events("owner_prompt")).toHaveLength(2);
  });

  test("capture off and zero retention leave the word in no event, log or store", async () => {
    for (const config of [{ owner_prompt_capture: false }, { owner_prompt_retention_days: 0 }]) {
      const hq = new Hq(config);
      await hq.prompt(`secret ${WORD}`);
      expect(hq.prompts()).toHaveLength(0);
      expect(hq.events("owner_prompt")).toHaveLength(1);
      expect(filesHold(hq.home, WORD)).toBe(false);
    }
  });

  test("capture on keeps the other keys of the config", async () => {
    const hq = new Hq({ tick: { interval_seconds: 30 } });
    await hq.cmd(["capture", "off"]);
    const text = readFileSync(join(hq.home, ".devd", "config.json"), "utf8");
    expect(JSON.parse(text)).toEqual({
      tick: { interval_seconds: 30 },
      owner_prompt_capture: false,
    });
  });
});

/** HQ as a transport: each call runs the real command on HQ's home. */
class World implements Transport {
  readonly hq = new Hq();
  readonly workerHome = homeWith({ hq: HQ_SSH });
  readonly replies: string[] = [];

  async exec(
    _m: string,
    argv: readonly string[],
    opts: ExecOptions,
  ): Promise<Result<RunOutput, TransportError>> {
    const at = argv.indexOf("devd");
    const env = Object.fromEntries(
      argv
        .slice(argv.indexOf("env") + 1, at)
        .map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]),
    );
    const stdin = opts.stdin ?? "";
    const res = await run(argv.slice(at + 1), {
      home: this.hq.home,
      clock: this.hq.clock,
      env,
      stdin: stdin.slice(stdin.indexOf("\n") + 1),
    });
    this.replies.push(res.out);
    return res.code === null
      ? err({ kind: "unreachable", detail: "x" })
      : ran(res.code, res.out, res.err);
  }

  worker(prompt: string) {
    const deps = depsFor(
      {
        home: this.workerHome,
        clock: this.hq.clock,
        env: {
          DEVD_SESSION_ID: ENG,
          DEVD_SESSION_SECRET: "s",
          DEVD_ROLE: "engineer",
          DEVD_CARD: "A-1",
          DEVD_PROJECT: "P",
        },
        transport: this,
        stdin: typed(ENG, prompt),
      },
      () => {},
      () => {},
    );
    return import("../../../src/cli/router.ts").then((m) =>
      m.main(["hook", "UserPromptSubmit"], deps),
    );
  }
}

describe("the Engineer policy is HQ's", () => {
  test("off, on and zero retention change the reply; the worker config does not", async () => {
    const w = new World();
    const workerConfig = readFileSync(join(w.workerHome, ".devd", "config.json"), "utf8");
    const lastReply = () => w.replies.at(-1);
    w.hq.setConfig({ owner_prompt_capture: false });
    await w.worker(`a ${WORD}`);
    expect(lastReply()).toBe('{"status":"off"}\n');
    expect(w.hq.prompts()).toHaveLength(0);
    expect(w.hq.events("session.owner-prompt")).toHaveLength(1);
    expect(JSON.parse(String(w.hq.events("session.owner-prompt")[0]?.data))).not.toHaveProperty(
      "prompt_id",
    );
    w.hq.setConfig({});
    await w.worker("b");
    expect(lastReply()).toBe('{"status":"stored"}\n');
    expect(w.hq.prompts()).toHaveLength(1);
    w.hq.setConfig({ owner_prompt_retention_days: 0 });
    await w.worker("c");
    expect(lastReply()).toBe('{"status":"zero-retention"}\n');
    expect(w.hq.prompts()).toHaveLength(1);
    expect(readFileSync(join(w.workerHome, ".devd", "config.json"), "utf8")).toBe(workerConfig);
  });

  test("a retry of the same uid gets duplicate under each policy", async () => {
    const w = new World();
    const call = (uid: string) =>
      w.hq.cmd(
        [
          "hq",
          "owner-prompt",
          "--session",
          ENG,
          "--role",
          "engineer",
          "--project",
          "P",
          "--card",
          "A-1",
          "--uid",
          uid,
        ],
        {},
        `x ${WORD}`,
      );
    const cases: [object, string][] = [
      [{ owner_prompt_capture: false }, "off"],
      [{}, "stored"],
      [{ owner_prompt_retention_days: 0 }, "zero-retention"],
    ];
    for (const [i, [config, status]] of cases.entries()) {
      w.hq.setConfig(config);
      expect((await call(`u${i}`)).out).toBe(`{"status":"${status}"}\n`);
      expect((await call(`u${i}`)).out).toBe('{"status":"duplicate"}\n');
    }
    expect(w.hq.prompts()).toHaveLength(1);
    expect(w.hq.sql("SELECT uid FROM ingested_uids")).toHaveLength(3);
  });
});

describe("devd prompts", () => {
  const seed = () => {
    const hq = new Hq();
    const day = (d: number) => Date.UTC(2026, 0, d);
    const plan: [string, number][] = [
      [TL, 1],
      [TL2, 1],
      [TL, 3],
      [TL2, 3],
    ];
    for (const [session, d] of plan) {
      hq.goto(day(d) + 3_600_000);
      hq.insertPrompt(session, d);
    }
    return hq;
  };

  test("purge with no flag exits non-zero and deletes nothing", async () => {
    const hq = seed();
    const res = await hq.cmd(["prompts", "purge"]);
    expect(res.code).not.toBe(0);
    expect(hq.prompts()).toHaveLength(4);
  });

  test("--session deletes only that session and prints the count", async () => {
    const hq = seed();
    const res = await hq.cmd(["prompts", "purge", "--session", TL]);
    expect(res.out).toBe("deleted 2\n");
    expect(hq.prompts().map((r) => r.session_id)).toEqual([TL2, TL2]);
  });

  test("--all deletes rows, list shows none, events remain", async () => {
    const hq = seed();
    const events = hq.events("owner_prompt").length;
    expect(events).toBe(4);
    expect((await hq.cmd(["prompts", "purge", "--all"])).out).toBe("deleted 4\n");
    expect((await hq.cmd(["prompts", "list"])).out).toBe("no prompts\n");
    expect(hq.events("owner_prompt")).toHaveLength(events);
  });

  test("list shows id, time, role, project and 80 characters", async () => {
    const hq = new Hq();
    await hq.prompt(`${"é".repeat(100)}`);
    const line = (await hq.cmd(["prompts", "list"])).out.trim();
    expect(line).toBe(`1  ${new Date(hq.clock.now()).toISOString()}  tl  P  ${"é".repeat(80)}`);
  });

  test("--before keeps rows from that UTC midnight on; --session narrows it", async () => {
    const hq = seed();
    expect(
      (await hq.cmd(["prompts", "purge", "--before", "2026-01-02", "--session", TL])).out,
    ).toBe("deleted 1\n");
    expect(hq.prompts()).toHaveLength(3);
    expect((await hq.cmd(["prompts", "purge", "--before", "2026-01-02"])).out).toBe("deleted 1\n");
    expect(hq.prompts().map((r) => r.at)).toEqual([
      Date.UTC(2026, 0, 3) + 3_600_000,
      Date.UTC(2026, 0, 3) + 3_600_000,
    ]);
  });

  test("an edge row at exactly the midnight is kept", async () => {
    const hq = new Hq();
    hq.goto(Date.UTC(2026, 0, 2));
    hq.insertPrompt(TL, 2);
    await hq.cmd(["prompts", "purge", "--before", "2026-01-02"]);
    expect(hq.prompts()).toHaveLength(1);
  });

  test("an invalid date exits non-zero and changes nothing", async () => {
    const hq = seed();
    for (const bad of ["2026-02-30", "yesterday", "2026-1-2", "2026-01-02T00:00:00Z", ""]) {
      const res = await hq.cmd(["prompts", "purge", "--before", bad]);
      expect(res.code).not.toBe(0);
    }
    expect(hq.prompts()).toHaveLength(4);
  });

  test("--all with --session or --before exits non-zero and deletes nothing", async () => {
    const hq = seed();
    for (const extra of [
      ["--session", TL],
      ["--before", "2026-01-02"],
    ]) {
      expect((await hq.cmd(["prompts", "purge", "--all", ...extra])).code).not.toBe(0);
    }
    expect(hq.prompts()).toHaveLength(4);
  });
});

describe("devd answer --owner-prompt", () => {
  const setup = async () => {
    const hq = new Hq();
    await hq.prompt("mine", TL);
    await hq.prompt("theirs", TL2);
    const ask = hq.store((s) =>
      s.addMessage({ kind: "session-ask", type: "ask", from: "owner", to: "tl:P", text: "q?" }),
    );
    return { hq, ask };
  };
  const linkOf = (hq: Hq) =>
    hq
      .sql("SELECT * FROM messages WHERE reply_to IS NOT NULL")
      .map((r) => ({ p: r.owner_prompt_id }));

  test("a prompt of the same session is stored on the answer row", async () => {
    const { hq, ask } = await setup();
    const own = hq.sql(`SELECT id FROM owner_prompts WHERE session_id = '${TL}'`)[0]?.id;
    const res = await hq.asTl(["answer", String(ask), "ok", "--owner-prompt", String(own)]);
    expect(res.code).toBe(0);
    expect(linkOf(hq)).toEqual([{ p: own }]);
  });

  test("another session's prompt, a missing id and capture off are refused", async () => {
    const { hq, ask } = await setup();
    const other = hq.sql(`SELECT id FROM owner_prompts WHERE session_id = '${TL2}'`)[0]?.id;
    const own = hq.sql(`SELECT id FROM owner_prompts WHERE session_id = '${TL}'`)[0]?.id;
    for (const id of [String(other), "999"]) {
      const res = await hq.asTl(["answer", String(ask), "no", "--owner-prompt", id]);
      expect(res.code).not.toBe(0);
    }
    hq.setConfig({ owner_prompt_capture: false });
    expect(
      (await hq.asTl(["answer", String(ask), "no", "--owner-prompt", String(own)])).code,
    ).not.toBe(0);
    expect(linkOf(hq)).toEqual([]);
    expect((await hq.asTl(["answer", String(ask), "plain"])).code).toBe(0);
    expect(linkOf(hq)).toEqual([{ p: null }]);
  });
});

describe("access to the prompt store", () => {
  const files = (dir: string): string[] =>
    readdirSync(join(REPO_ROOT, dir), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".ts"))
      .map((e) => relative(REPO_ROOT, join(e.parentPath, e.name)));
  /** The index after the `${ ... }` that starts at `i`. */
  const skipSubstitution = (src: string, from: number): number => {
    let depth = 0;
    let i = from + 1;
    do {
      if (src[i] === "{") depth++;
      if (src[i] === "}") depth--;
      i++;
    } while (i < src.length && depth > 0);
    return i;
  };
  /** The literal that opens with the quote at `start`; a substitution becomes a NUL. */
  const readLiteral = (src: string, start: number): { value: string; end: number } => {
    const quote = src[start];
    let value = "";
    let i = start + 1;
    while (i < src.length && src[i] !== quote) {
      if (src[i] === "\\") i++;
      else if (quote === "`" && src[i] === "$" && src[i + 1] === "{") {
        value += "\u0000";
        i = skipSubstitution(src, i);
        continue;
      }
      value += src[i] ?? "";
      i++;
    }
    return { value, end: i + 1 };
  };
  /** The index after the comment that starts at `i`, or `i` when there is none. */
  const skipComment = (src: string, i: number): number => {
    if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i);
      return end < 0 ? src.length : end;
    }
    if (!src.startsWith("/*", i)) return i;
    const end = src.indexOf("*/", i + 2);
    return end < 0 ? src.length : end + 2;
  };
  /** Each string literal of a source with its span; comments are skipped. */
  const spans = (src: string): { value: string; start: number; end: number }[] => {
    const found: { value: string; start: number; end: number }[] = [];
    for (let i = 0; i < src.length; ) {
      const after = skipComment(src, i);
      if (after !== i) i = after;
      else if ("\"'`".includes(src[i] ?? "")) {
        const lit = readLiteral(src, i);
        found.push({ value: lit.value, start: i, end: lit.end });
        i = lit.end;
      } else i++;
    }
    return found;
  };
  /** The string literals of a source, with `a" + "b` pieces joined. */
  const literals = (src: string): string[] => {
    const joined: string[] = [];
    let prevEnd = -1;
    for (const lit of spans(src)) {
      const plus = prevEnd >= 0 && src.slice(prevEnd, lit.start).replace(/\s+/g, "") === "+";
      if (plus && joined.length > 0) joined[joined.length - 1] += lit.value;
      else joined.push(lit.value);
      prevEnd = lit.end;
    }
    return joined;
  };
  /** The value of `a + "b" + C` when every part is a literal or a known constant; else null. */
  const foldSum = (expr: string, known: ReadonlyMap<string, string>): string | null => {
    let value = "";
    for (const part of expr.split(/(?<!["'`])\+(?![^"'`]*["'`]\s*[+;,)])/)) {
      const text = part.trim();
      const lits = literals(text);
      if (lits.length === 1 && /^(["'`]).*\1$/s.test(text)) value += lits[0];
      else if (known.has(text)) value += known.get(text) ?? "";
      else return null;
    }
    return value;
  };
  /** The source path an import specifier names, or null when it is not one of the sources. */
  const targetOf = (from: string, spec: string, sources: Record<string, string>): string | null => {
    if (!spec.startsWith(".")) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    return [base, `${base}.ts`].find((c) => Object.hasOwn(sources, c)) ?? null;
  };
  /** The `[local name, exported name]` pairs of an import list such as `A, B as C`. */
  const namesOf = (list: string): [string, string][] =>
    list
      .split(",")
      .map((item) => item.trim().split(/\s+as\s+/))
      .filter((parts) => (parts[0] ?? "") !== "")
      .map((parts): [string, string] => [parts[1] ?? parts[0] ?? "", parts[0] ?? ""]);
  /** The `[local name, exported name, target path]` of each named import of a module. */
  const importsOf = (path: string, sources: Record<string, string>): [string, string, string][] => {
    const text = sources[path] ?? "";
    const re = /\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
    return [...text.matchAll(re)].flatMap((m) => {
      const target = targetOf(path, m[2] ?? "", sources);
      return target === null
        ? []
        : namesOf(m[1] ?? "").map(([l, n]): [string, string, string] => [l, n, target]);
    });
  };
  /** The `const NAME = <sum>` declarations of one module. */
  const declsOf = (text: string): [string, string][] =>
    [...text.matchAll(/\b(?:const|let)\s+(\w+)(?:\s*:\s*string)?\s*=\s*([^;\n]+?)\s*;?\s*$/gm)].map(
      (m): [string, string] => [m[1] ?? "", m[2] ?? ""],
    );
  /** Adds to `scope` the values of the named imports that are already known. */
  const addImported = (
    scope: Map<string, string>,
    imports: [string, string, string][],
    scopes: ReadonlyMap<string, Map<string, string>>,
  ): void => {
    for (const [local, name, target] of imports) {
      const value = scopes.get(target)?.get(name);
      if (value !== undefined) scope.set(local, value);
    }
  };
  /** Adds to `scope` the declarations that fold to a short single-line value. */
  const addDeclared = (scope: Map<string, string>, decls: [string, string][]): void => {
    for (const [name, expr] of decls) {
      const folded = foldSum(expr, scope);
      if (folded !== null && folded.length <= 64 && !folded.includes("\n")) scope.set(name, folded);
    }
  };
  /**
   * The constants each module can see: its own declarations and its named imports, folded
   * until nothing new resolves. A name is looked up in its own module, never in another one.
   */
  const scopesOf = (sources: Record<string, string>): Map<string, Map<string, string>> => {
    const scopes = new Map<string, Map<string, string>>();
    for (const path of Object.keys(sources)) scopes.set(path, new Map());
    for (let pass = 0; pass < 6; pass++)
      for (const [path, text] of Object.entries(sources)) {
        const scope = scopes.get(path) ?? new Map<string, string>();
        addImported(scope, importsOf(path, sources), scopes);
        addDeclared(scope, declsOf(text));
      }
    return scopes;
  };
  /** The source with each known constant replaced by its value, inside templates and outside. */
  const withConstants = (text: string, known: ReadonlyMap<string, string>): string => {
    if (known.size === 0) return text;
    const names = [...known.keys()].filter((n) => /^\w+$/.test(n)).join("|");
    const inTemplate = new RegExp(`\\$\\{(${names})\\}`, "g");
    const bare = new RegExp(`(?<![.\\w"'])(${names})(?![\\w"':])`, "g");
    return text
      .replace(inTemplate, (_, n: string) => known.get(n) ?? "")
      .replace(bare, (_, n: string) => JSON.stringify(known.get(n) ?? ""));
  };
  /** The paths whose string literals, with constants folded in, name the table in any spelling. */
  const namingFiles = (sources: Record<string, string>): string[] => {
    const scopes = scopesOf(sources);
    return Object.entries(sources)
      .filter(([path, text]) =>
        literals(withConstants(text, scopes.get(path) ?? new Map())).some((v) =>
          /owner_prompts/i.test(v),
        ),
      )
      .map(([path]) => path);
  };
  const SUB = "$" + "{";
  const METHODS =
    /\b(recordOwnerPrompt|ingestEngineerPrompt|getOwnerPrompt|listOwnerPrompts|countOwnerPrompts|purgeOwnerPrompts|expireOwnerPrompts|ownerPromptsForClassifier)\b/;

  test("SQL naming owner_prompts is in the store module only", () => {
    expect(readFileSync(join(REPO_ROOT, "src/core/store.ts"), "utf8")).toContain("owner_prompts");
    const others = Object.fromEntries(
      files("src")
        .filter((f) => f !== "src/core/store.ts")
        .map((f) => [f, readFileSync(join(REPO_ROOT, f), "utf8")]),
    );
    expect(Object.keys(others).length).toBeGreaterThan(100);
    expect(namingFiles(others)).toEqual([]);
  });

  test("the store module exports no string that names the table", async () => {
    const store = await import("../../../src/core/store.ts");
    const named = Object.values(store).filter(
      (v) => typeof v === "string" && /owner_prompts/i.test(v),
    );
    expect(named).toEqual([]);
  });

  test("the scan catches plain, quoted, schema-prefixed, joined and imported names", () => {
    const bad: Record<string, string> = {
      plain: "db.query('SELECT * FROM owner_prompts')",
      quoted: 'db.run(`DELETE FROM "owner_prompts"`)',
      schema: "db.run('INSERT INTO main.owner_prompts VALUES (1)')",
      backtick: "db.run(\"UPDATE `owner_prompts` SET text = ''\")",
      bracket: "db.run('SELECT 1 FROM x JOIN [owner_prompts] ON 1')",
      constant: 'export const TABLE_NAME = "owner_prompts";',
      assembled: 'export const T = "owner_" +\n  "prompts";',
      upper: "db.run('select * from OWNER_PROMPTS')",
    };
    for (const [name, text] of Object.entries(bad))
      expect(namingFiles({ [name]: text })).toEqual([name]);
    // A name built through an intermediate constant and used in another file is found in both.
    const pair = {
      "a.ts": 'const P = "prompts";\nexport const T = "owner_" + P;',
      "b.ts": `import { T } from "./a"; db.run(\`DELETE FROM \${T}\`);`,
      "c.ts": 'import { T } from "./a"; db.run("DELETE FROM " + T);',
      "e.ts": 'import { T as Q } from "./a"; db.run("DELETE FROM " + Q);',
      "d.ts": 'const X = "other";\nexport const U = X + "_tables";',
    };
    expect(namingFiles(pair)).toEqual(["a.ts", "b.ts", "c.ts", "e.ts"]);
    // The same constant name in an unrelated module must not hide or invent a hit.
    const collide = {
      "x.ts": 'const T = "safe";\nexport const P = "safe";',
      "a.ts": 'export const T = "owner_" + "prompts";',
      "y.ts": 'const T = "other";',
      "b.ts": 'import { T } from "./a"; db.run("DELETE FROM " + T);',
      "m/c.ts": 'import { T as Q } from "../a"; db.run("DELETE FROM " + Q);',
      "z.ts": 'import { P as T } from "./x"; db.run("DELETE FROM " + T);',
    };
    expect(namingFiles(collide)).toEqual(["a.ts", "b.ts", "m/c.ts"]);
    const fine = {
      field: [
        "const row = { owner_prompts: c.owner_prompts };",
        `const t = \`n ${SUB}c.owner_prompts} ${SUB}f(\`${SUB}g}\`)}\`;`,
      ].join("\n"),
      comment: "// FROM owner_prompts\n/* owner_prompts */ const x = 1;",
    };
    expect(namingFiles(fine)).toEqual([]);
  });

  test("the tracker, push, metrics and export modules do not call the prompt methods", () => {
    const guarded = [
      ...files("src/trackers"),
      ...files("src/messages"),
      ...files("src/metrics"),
      "src/cli/tracker.ts",
      "src/cli/eval-extract.ts",
      "src/cli/events.ts",
      "src/cli/metrics.ts",
      "src/cli/metrics-time.ts",
      "src/cli/metrics-timeline.ts",
    ].map((f) => (f.startsWith("src/") ? f : `src/${f}`));
    expect(guarded.length).toBeGreaterThan(5);
    const hits = guarded.filter(
      (f) =>
        existsSync(join(REPO_ROOT, f)) && METHODS.test(readFileSync(join(REPO_ROOT, f), "utf8")),
    );
    expect(hits).toEqual([]);
  });
});

describe("the store file", () => {
  test("a fresh install creates it with mode 0600", () => {
    const dir = tempDir();
    const path = join(dir, "sub", "devd.db");
    const opened = Store.open(path, new FakeClock(1));
    expect(opened.ok).toBe(true);
    if (opened.ok) opened.value.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("an older file readable by others is closed to them", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "devd.db");
    writeFileSync(path, "", { mode: 0o644 });
    const opened = Store.open(path, new FakeClock(1));
    if (opened.ok) opened.value.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("exports never hold prompt text", () => {
  test("eval extract and events --json do not contain the word", async () => {
    const hq = new Hq();
    await hq.prompt(`export ${WORD}`);
    expect(hq.prompts()).toHaveLength(1);
    const asked = hq.store((st) =>
      st.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "owner",
        to: "tl:P",
        text: "exportable question",
      }),
    );
    const out = join(hq.home, "eval");
    const res = await hq.cmd(["eval", "extract", "--out", out, "--db", hq.dbPath]);
    expect(res.code).toBe(0);
    const file = join(out, `case-${asked}.json`);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("exportable question");
    expect(filesHold(out, WORD)).toBe(false);
    hq.clock.advance(60_000);
    const events = await hq.cmd(["events", "--kind", "owner_prompt", "--since", "24h", "--json"]);
    expect(events.out).toContain("prompt_id");
    expect(events.out).not.toContain(WORD);
    expect(res.out + res.err).not.toContain(WORD);
  });
});

describe("a worker runs none of the HQ-only commands", () => {
  test("capture, prompts list and prompts purge --all exit non-zero and change nothing", async () => {
    const hq = new Hq();
    await hq.prompt("kept");
    const workerHome = homeWith({ hq: HQ_SSH });
    const config = readFileSync(join(workerHome, ".devd", "config.json"), "utf8");
    for (const argv of [
      ["capture"],
      ["capture", "off"],
      ["prompts", "list"],
      ["prompts", "purge", "--all"],
    ]) {
      const res = await run(argv, { home: workerHome, clock: hq.clock });
      expect(res.code).not.toBe(0);
    }
    expect(readFileSync(join(workerHome, ".devd", "config.json"), "utf8")).toBe(config);
    expect(existsSync(join(workerHome, ".devd", "devd.db"))).toBe(false);
    expect(hq.prompts()).toHaveLength(1);
  });
});
