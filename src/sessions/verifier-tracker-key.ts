import { apiKeyEnvOf, type Config, devdHome } from "../core/config.ts";
import { trackerKey } from "../trackers/key.ts";

type EnvMap = Readonly<Record<string, string | undefined>>;

/**
 * The project's own tracker key, by its `api_key_env` name, for the environment of a verifier
 * session of that project. It is read the way a TL reads it (poll env file, then the caller's
 * environment). No other project's key, no file and no encoding: the value reaches the session
 * only as a variable of the launch process. A file connection, a worker or a missing key give none.
 */
export function verifierTrackerKey(
  config: Config | undefined,
  project: string | undefined,
  env: EnvMap,
): Readonly<Record<string, string>> {
  if (config === undefined || project === undefined) return {};
  const connection = config.projects?.[project]?.connection;
  const name = apiKeyEnvOf(connection === undefined ? undefined : config.connections?.[connection]);
  if (name === null) return {};
  const key = trackerKey(config, name, {
    kind: "env-or-poll",
    env,
    home: devdHome(env),
    verifier: true,
  });
  return key.ok && key.value.value !== null ? { [name]: key.value.value } : {};
}
