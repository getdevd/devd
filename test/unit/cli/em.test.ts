import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { EmFiles } from "../../../src/cli/em.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DEFAULT_VOICE =
  "Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";
const persona = (name = "Kai", pronouns = "they/them", voice = DEFAULT_VOICE) =>
  `Your name is ${name}. Use ${pronouns} for yourself. ${voice}\n`;
const dirNames = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);

function world() {
  const home = tempDir();
  const clock = new FakeClock(1_000);
  const dir = join(home, ".devd");
  const log = join(dir, "em-settings.log.jsonl");
  const personaFile = join(dir, "em-persona.md");

  function deps(
    role: string | null = "em",
    outRef: { value: string } = { value: "" },
    errRef: { value: string } = { value: "" },
  ) {
    return depsFor(
      { home, clock, env: role === null ? {} : { DEVD_ROLE: role } },
      (text) => (outRef.value += text),
      (text) => (errRef.value += text),
    );
  }

  async function run(args: string[], role: string | null = "em") {
    const outRef = { value: "" };
    const errRef = { value: "" };
    const code = await main(["em", ...args], deps(role, outRef, errRef));
    return { code, out: outRef.value, err: errRef.value };
  }

  async function direct(args: string[], files: EmFiles, role: string | null = "em") {
    const outRef = { value: "" };
    const errRef = { value: "" };
    const mod = await import("../../../src/cli/em.ts");
    const code = await mod.emCommand(args, deps(role, outRef, errRef), files);
    return { code, out: outRef.value, err: errRef.value };
  }

  return { home, clock, dir, log, personaFile, deps, run, direct };
}

const realFiles: EmFiles = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  read: (path) => readFileSync(path, "utf8"),
  append: (path, text) => appendFileSync(path, text),
  write: (path, text) => writeFileSync(path, text),
};

describe("devd em settings", () => {
  test("1. set name records the injected clock and writes only the log and persona", async () => {
    const t = world();
    expect(await t.run(["set", "name", "Rin"])).toEqual({
      code: 0,
      out: "em name set: Kai -> Rin\n",
      err: "",
    });
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Rin"));
    expect(readFileSync(t.log, "utf8")).toBe(
      '{"seq":1,"at":1000,"field":"name","old":"Kai","new":"Rin"}\n',
    );
    expect(readdirSync(t.dir).sort()).toEqual(["em-persona.md", "em-settings.log.jsonl"]);
  });

  test("2. pronouns and voice update the exact persona text", async () => {
    const empty = world();
    const defaultVoiceSet = await empty.run(["set", "voice", "Write short."]);
    expect(defaultVoiceSet.out).toBe(`em voice set: ${DEFAULT_VOICE} -> Write short.\n`);
    expect(readFileSync(empty.personaFile, "utf8")).toBe(
      persona("Kai", "they/them", "Write short."),
    );

    const t = world();
    expect(await t.run(["set", "pronouns", "she/her"])).toEqual({
      code: 0,
      out: "em pronouns set: they/them -> she/her\n",
      err: "",
    });
    expect(readFileSync(t.personaFile, "utf8")).toBe(
      `Your name is Kai. Use she/her for yourself. ${DEFAULT_VOICE}\n`,
    );
    const voice = await t.run(["set", "voice", "Write short."]);
    expect(voice.out).toBe(`em voice set: ${DEFAULT_VOICE} -> Write short.\n`);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Kai", "she/her", "Write short."));
  });

  test("3. setting the current value writes nothing on an empty home or existing log", async () => {
    const empty = world();
    expect(await empty.run(["set", "name", "Kai"])).toEqual({
      code: 0,
      out: "em name unchanged: Kai\n",
      err: "",
    });
    expect(existsSync(empty.dir)).toBe(false);
    const t = world();
    await t.run(["set", "name", "Rin"]);
    expect(await t.run(["set", "name", "Rin"])).toEqual({
      code: 0,
      out: "em name unchanged: Rin\n",
      err: "",
    });
    expect(readFileSync(t.log, "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  test("4. only DEVD_ROLE=em may set or undo, and refusals leave empty and seeded homes unchanged", async () => {
    for (const role of ["engineer", "tl", null]) {
      const empty = world();
      for (const args of [["set", "name", "Rin"], ["undo"]]) {
        expect(await empty.run(args, role)).toEqual({
          code: 1,
          out: "",
          err: "devd em: only an EM session may change the EM settings\n",
        });
        expect(dirNames(empty.dir)).toEqual([]);
      }
      const seeded = world();
      mkdirSync(seeded.dir, { recursive: true });
      writeFileSync(seeded.log, '{"seq":1,"at":1,"field":"name","old":"Kai","new":"Ann"}\n');
      writeFileSync(seeded.personaFile, "custom text\n");
      const beforeLog = readFileSync(seeded.log);
      const beforePersona = readFileSync(seeded.personaFile);
      for (const args of [["set", "name", "Rin"], ["undo"]]) {
        expect((await seeded.run(args, role)).err).toBe(
          "devd em: only an EM session may change the EM settings\n",
        );
        expect(readFileSync(seeded.log).equals(beforeLog)).toBe(true);
        expect(readFileSync(seeded.personaFile).equals(beforePersona)).toBe(true);
      }
    }
  });

  test("5. trims values, accepts 300 characters, and refuses invalid values without writes", async () => {
    const t = world();
    expect((await t.run(["set", "name", "  Rin  "])).out).toBe("em name set: Kai -> Rin\n");
    expect((await t.run(["set", "voice", "x".repeat(300)])).code).toBe(0);
    for (const value of ["", "   ", "x".repeat(301), "line\nbreak", "line\rbreak"]) {
      const invalid = world();
      const result = await invalid.run(["set", "name", value]);
      expect(result.code).toBe(2);
      expect(result.err.startsWith("devd em: usage:")).toBe(true);
      expect(dirNames(invalid.dir)).toEqual([]);
    }
  });

  test("6. invalid subcommands, fields, values, and extra arguments are usage errors", async () => {
    const cases = [
      [],
      ["set", "colour", "red"],
      ["set", "name"],
      ["set", "name", "A", "B"],
      ["undo", "now"],
      ["reset"],
    ];
    for (const args of cases) {
      const t = world();
      const result = await t.run(args);
      expect(result.code).toBe(2);
      expect(result.err.startsWith("devd em: usage:")).toBe(true);
      expect(dirNames(t.dir)).toEqual([]);
    }
  });

  test("7. undo follows stack order across repeated changes", async () => {
    const t = world();
    await t.run(["set", "name", "Ann"]);
    t.clock.advance(1_000);
    await t.run(["set", "name", "Bo"]);
    t.clock.advance(1_000);
    expect(await t.run(["undo"])).toEqual({
      code: 0,
      out: "em name undone: Bo -> Ann\n",
      err: "",
    });
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Ann"));
    t.clock.advance(1_000);
    await t.run(["set", "name", "Cy"]);
    t.clock.advance(1_000);
    expect((await t.run(["undo"])).out).toBe("em name undone: Cy -> Ann\n");
    t.clock.advance(1_000);
    expect((await t.run(["undo"])).out).toBe("em name undone: Ann -> Kai\n");
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona());
    t.clock.advance(1_000);
    expect(await t.run(["undo"])).toEqual({
      code: 1,
      out: "",
      err: "devd em undo: nothing to undo\n",
    });
    const lines = readFileSync(t.log, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[2]).toBe('{"seq":3,"at":3000,"field":"name","old":"Bo","new":"Ann","undo":2}');
  });

  test("8. sequence numbers advance when every operation shares one timestamp", async () => {
    const t = world();
    await t.run(["set", "name", "Ann"]);
    await t.run(["set", "name", "Bo"]);
    expect((await t.run(["undo"])).out).toBe("em name undone: Bo -> Ann\n");
    expect((await t.run(["undo"])).out).toBe("em name undone: Ann -> Kai\n");
    const rows = readFileSync(t.log, "utf8")
      .trimEnd()
      .split("\n")
      .map((x) => JSON.parse(x));
    expect(rows.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
    expect(rows.map((x) => x.at)).toEqual([1_000, 1_000, 1_000, 1_000]);
  });

  test("9. undo restores the field of the latest change, not the whole persona", async () => {
    const t = world();
    await t.run(["set", "name", "Rin"]);
    await t.run(["set", "voice", "Write short."]);
    const result = await t.run(["undo"]);
    expect(result.out).toBe(`em voice undone: Write short. -> ${DEFAULT_VOICE}\n`);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Rin"));
  });

  test("10. malformed logs refuse set and undo without changing any file", async () => {
    const validSet = '{"seq":1,"at":1,"field":"name","old":"Kai","new":"Ann"}';
    const fixtures = [
      "{oops\n",
      `${validSet}\n{"seq":2,"at":2\n`,
      '{"seq":1,"at":1}\n',
      `${validSet}\n${validSet}\n`,
      `${validSet}\n{"seq":2,"at":2,"field":"name","old":"Ann","new":"Kai","undo":9}\n`,
      "null\n",
      "[]\n",
      `${validSet}\n{"seq":2,"at":2,"field":"name","old":"Ann","new":"Kai","undo":1}\n{"seq":3,"at":3,"field":"name","old":"Kai","new":"Ann","undo":2}\n`,
    ];
    for (const text of fixtures) {
      const t = world();
      mkdirSync(t.dir, { recursive: true });
      writeFileSync(t.log, text);
      writeFileSync(t.personaFile, "custom text\n");
      const beforeLog = readFileSync(t.log);
      const beforePersona = readFileSync(t.personaFile);
      for (const args of [["set", "name", "Rin"], ["undo"]]) {
        const result = await t.run(args);
        expect(result.code).toBe(1);
        expect(result.err.startsWith("devd em: em-settings.log.jsonl is not valid")).toBe(true);
        expect(readFileSync(t.log).equals(beforeLog)).toBe(true);
        expect(readFileSync(t.personaFile).equals(beforePersona)).toBe(true);
        expect(readdirSync(t.dir).sort()).toEqual(["em-persona.md", "em-settings.log.jsonl"]);
      }
    }
  });

  test("11. append failure writes nothing, persona failure leaves a replayable log", async () => {
    const appendFail = world();
    const failedLogFiles: EmFiles = {
      ...realFiles,
      append: () => {
        throw new Error("disk full");
      },
    };
    const logFailure = await appendFail.direct(["set", "name", "Rin"], failedLogFiles);
    expect(logFailure.code).toBe(1);
    expect(logFailure.err.startsWith("devd em: could not write em-settings.log.jsonl")).toBe(true);
    expect(existsSync(appendFail.log)).toBe(false);
    expect(existsSync(appendFail.personaFile)).toBe(false);

    const personaFail = world();
    const failedPersonaFiles: EmFiles = {
      ...realFiles,
      write: () => {
        throw new Error("read only");
      },
    };
    const failed = await personaFail.direct(["set", "name", "Rin"], failedPersonaFiles);
    expect(failed.code).toBe(1);
    expect(failed.err.startsWith("devd em: could not write em-persona.md")).toBe(true);
    expect(readFileSync(personaFail.log, "utf8")).toContain('"new":"Rin"');
    expect((await personaFail.run(["set", "voice", "Write short."])).code).toBe(0);
    expect(readFileSync(personaFail.personaFile, "utf8")).toBe(
      persona("Rin", "they/them", "Write short."),
    );

    const undo = world();
    await undo.direct(["set", "name", "Rin"], failedPersonaFiles);
    expect((await undo.run(["undo"])).code).toBe(0);
    expect(readFileSync(undo.personaFile, "utf8")).toBe(persona());
  });

  test("12. a changed setting replaces hand-edited persona text and preserves other files", async () => {
    const t = world();
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(t.personaFile, "custom text\n");
    writeFileSync(join(t.dir, "other.txt"), "keep\n");
    expect((await t.run(["set", "name", "Rin"])).code).toBe(0);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Rin"));
    expect(readFileSync(join(t.dir, "other.txt"), "utf8")).toBe("keep\n");
  });

  test("13. the CLI router dispatches set and undo", async () => {
    const t = world();
    expect((await t.run(["set", "name", "Rin"])).out).toBe("em name set: Kai -> Rin\n");
    t.clock.advance(1_000);
    expect(await t.run(["undo"])).toEqual({
      code: 0,
      out: "em name undone: Rin -> Kai\n",
      err: "",
    });
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona());
    expect(readFileSync(t.log, "utf8").split("\n")[1]).toBe(
      '{"seq":2,"at":2000,"field":"name","old":"Rin","new":"Kai","undo":1}',
    );
  });

  test("a valid final JSONL record without a newline remains separated when appended", async () => {
    const t = world();
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(t.log, '{"seq":1,"at":1,"field":"name","old":"Kai","new":"Ann"}');
    expect((await t.run(["set", "pronouns", "she/her"])).code).toBe(0);
    expect(readFileSync(t.log, "utf8").split("\n")).toHaveLength(3);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Ann", "she/her"));
  });

  test("14. roles/em-reference.md has one instruction line with all required commands and response", async () => {
    const role = readFileSync(join(process.cwd(), "roles", "em-reference.md"), "utf8");
    const lines = role.split("\n").filter((line) => line.startsWith("- "));
    const instruction = lines.find((line) =>
      [
        "devd em set name",
        "devd em set pronouns",
        "devd em set voice",
        "devd em undo",
        "tell the owner what the command printed",
      ].every((phrase) => line.includes(phrase)),
    );
    expect(instruction).toBeDefined();
  });

  test("15. every call rebuilds state by replaying the log rather than process memory", async () => {
    const t = world();
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(
      t.log,
      `{"seq":1,"at":1,"field":"name","old":"Kai","new":"Ann"}\n{"seq":2,"at":2,"field":"voice","old":${JSON.stringify(DEFAULT_VOICE)},"new":"Write short."}\n`,
    );
    expect((await t.run(["set", "pronouns", "she/her"])).code).toBe(0);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Ann", "she/her", "Write short."));
    expect((await t.run(["undo"])).out).toBe("em pronouns undone: she/her -> they/them\n");
    expect((await t.run(["undo"])).out).toBe(`em voice undone: Write short. -> ${DEFAULT_VOICE}\n`);
    expect(readFileSync(t.personaFile, "utf8")).toBe(persona("Ann"));
  });
});
