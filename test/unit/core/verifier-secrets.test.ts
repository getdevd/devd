import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import {
  metadataSecretReader,
  readVerifierSecrets,
  scrubSecrets,
  secretsOfSession,
  unreadableSecretName,
} from "../../../src/core/verifier-secrets.ts";
import { tempDir } from "../../helpers/tmp.ts";

const base = {
  db_path: "/var/lib/devd/devd.db",
  connections: {},
  projects: { p: { repo: "/hq/p" } },
};

function load(verifier_secrets: unknown) {
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({ ...base, projects: { p: { repo: "/hq/p", verifier_secrets } } }),
  );
  return loadConfig(path);
}

describe("verifier_secrets in the project config", () => {
  test("two valid entries parse; a missing or empty map changes nothing", () => {
    const two = load({ SHOP_PW: "staging-SHOP_PW", OTHER_KEY: "staging-OTHER_KEY" });
    expect(two.ok).toBe(true);
    expect(two.ok && two.value.projects?.p?.verifier_secrets).toEqual({
      SHOP_PW: "staging-SHOP_PW",
      OTHER_KEY: "staging-OTHER_KEY",
    });
    expect(load({}).ok).toBe(true);
    expect(load(undefined).ok).toBe(true);
  });

  test("a reserved or malformed name, and a malformed id, are refused with the entry named", () => {
    const bad: Record<string, string> = {
      DEVD_X: "staging-X",
      GOOGLE_X: "staging-X",
      GIT_X: "staging-X",
      PATH: "staging-X",
      HOME: "staging-X",
      lower_case: "staging-X",
      GOOD_NAME: "prod-not-the-form-SECRETVALUE",
    };
    for (const [name, id] of Object.entries(bad)) {
      const res = load({ [name]: id });
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      const text = describeConfigError(res.error);
      expect(text).toContain(`entry ${name}`);
      expect(text).not.toContain(id);
    }
  });
});

describe("reading and scrubbing", () => {
  test("a failed read names the variable and the step and holds no value", async () => {
    const res = await readVerifierSecrets({ A_B: "staging-A_B" }, async () => err("HTTP 403"));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("A_B");
    expect(res.error).toContain("Secret Manager read");
    expect(unreadableSecretName(res.error)).toBe("A_B");
  });

  test("the value of each variable is replaced by its name, the longest first", () => {
    const text = "len=9 line=abc123abc and abc";
    expect(scrubSecrets(text, { SHORT: "abc", LONG: "abc123abc" })).toBe(
      "len=9 line=LONG and SHORT",
    );
    expect(scrubSecrets("nothing", { X: "" })).toBe("nothing");
  });

  test("the values of a session are those of the names it was started with, not the config", () => {
    const env = { DEVD_VERIFIER_SECRET_NAMES: "A,B", A: "one", PATH: "/bin", C: "x" };
    expect(secretsOfSession(env)).toEqual({ A: "one" });
  });

  test("the metadata reader returns the decoded latest version", async () => {
    const urls: string[] = [];
    const fetcher = Object.assign(
      async (url: string | URL | Request) => {
        const text = String(url);
        urls.push(text);
        return text.includes("metadata")
          ? Response.json({ access_token: "tok" })
          : Response.json({ payload: { data: Buffer.from("s3cret\n").toString("base64") } });
      },
      { preconnect: () => {} },
    );
    const res = await metadataSecretReader(fetcher, {}, "proj")("staging-A");
    expect(res).toEqual(ok("s3cret\n"));
    expect(urls[1]).toContain("/projects/proj/secrets/staging-A/versions/latest:access");
  });
});
