import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { err, ok, type Result } from "../core/result.ts";
import { killGroup, spawnDetached } from "../core/run.ts";
import { metadataSecretReader } from "../core/verifier-secrets.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd staging-signin --email <plus-address> [--caller NAME] (--cdp URL | --launch)
                          [--web URL]

  --email <address>  the agent account: a plus-address of an allowed base, such as
                     name+<tag>@example.com
  --caller NAME      who signs in; sent in the sign-in body (default devd)
  --cdp URL          attach to a Chrome that was started with remote debugging
  --web URL          the staging web origin; the sign-in link must be on it (default: the
                     origin of the link the staging API returns)
  --launch           start a headless Chrome with a fresh temporary profile, sign in,
                     keep it running and print its debugging URL (CHROME_BIN, else the
                     first of google-chrome, chromium on the path)

Signs a Chrome profile in to the staging web app. The staging sign-in secret is read
inside the process; it, the session token and the sign-in link are never printed or written.`;

const STEP_TIMEOUT_MS = 30_000;
const POLL_MS = 250;

/** A Chrome the command started: its debugging URL, and a way to stop it and drop its profile. */
type Launched = { readonly url: string; readonly stop: () => void };

/** What the sign-in needs from the outside. Tests replace each part. */
export type SigninIo = {
  readonly fetch: typeof fetch;
  readonly clock: Clock;
  /** The sign-in secret; the error names a step, never a value. */
  readonly secret: () => Promise<Result<string, string>>;
  readonly which: (command: string) => string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** True when the URL's host is a staging host this command may call. */
  readonly stagingHost: (url: URL) => boolean;
  /** The staging API origin, from the config. */
  readonly api: string;
  /** The id of the secret that holds the sign-in secret, from the config. */
  readonly secretId: string;
  /** The two localStorage keys that hold the web app's session; removing them is the only sign-out. */
  readonly storageKeys: { readonly access: string; readonly refresh: string };
  /** The base addresses whose plus-addresses may sign in, from the config. */
  readonly bases: readonly string[];
  /** The staging web origin the caller passed with --web; null takes it from the sign-in link. */
  readonly web: string | null;
  /** Starts a headless Chrome on a fresh temporary profile. */
  readonly startChrome: (binary: string) => Promise<Result<Launched, string>>;
};

type SigninOptions = {
  readonly email: string;
  readonly caller: string;
  readonly cdp: string | null;
  readonly launch: boolean;
};

type SigninOutcome = {
  readonly email: string;
  readonly isGuest: boolean;
  readonly expiresAt: string;
  readonly debuggingUrl: string | null;
};

/** A failure names the step that failed and never a value. */
function fail(step: string, detail: string): Result<never, string> {
  return err(`failed at ${step}: ${detail}`);
}

const SignInReply = z.object({
  signin_url: z.string().min(1),
  expires_at: z.union([z.string(), z.number()]),
});
const MeReply = z.object({ email: z.string().min(1), is_guest: z.boolean() });
const Frame = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const TargetReply = z.object({ targetId: z.string() });
const SessionReply = z.object({ sessionId: z.string() });
const EvalReply = z.object({ result: z.object({ value: z.unknown() }) });
const PageState = z.object({ p: z.string(), o: z.string(), t: z.string().nullable() });

/** The email rule: a plus-address of an allowed base. */
function checkEmail(email: string, bases: readonly string[]): boolean {
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  const local = email.slice(0, at).toLowerCase();
  const domain = email.slice(at + 1).toLowerCase();
  return bases.some((base) => {
    const [name = "", host] = base.split("@");
    return (
      host === domain &&
      local.startsWith(`${name}+`) &&
      /^[a-z0-9._-]+$/.test(local.slice(name.length + 1))
    );
  });
}

/** Deny by default: the one configured API host is allowed, every other host is refused. */
function onlyHostOf(api: string): (url: URL) => boolean {
  const host = parseUrl(api)?.host;
  return (url) => url.protocol === "https:" && url.host === host;
}

function parseUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** A minimal Chrome DevTools protocol client over one browser websocket. */
class Cdp {
  private next = 1;
  private readonly waiting = new Map<number, (reply: z.infer<typeof Frame>) => void>();
  private readonly socket: WebSocket;
  private readonly clock: Clock;

  private constructor(socket: WebSocket, clock: Clock) {
    this.socket = socket;
    this.clock = clock;
    socket.addEventListener("message", (event) => {
      const frame = Frame.safeParse(parseJson(String(event.data)));
      if (frame.success && frame.data.id !== undefined)
        this.waiting.get(frame.data.id)?.(frame.data);
    });
  }

  static open(url: string, clock: Clock): Promise<Cdp | null> {
    return new Promise((resolve) => {
      const socket = new WebSocket(url);
      const cancel = clock.timer(STEP_TIMEOUT_MS, () => {
        socket.close();
        resolve(null);
      });
      socket.addEventListener("open", () => {
        cancel();
        resolve(new Cdp(socket, clock));
      });
      socket.addEventListener("error", () => {
        cancel();
        resolve(null);
      });
    });
  }

  call(method: string, params: object, sessionId?: string): Promise<Result<unknown, string>> {
    const id = this.next++;
    return new Promise((resolve) => {
      const cancel = this.clock.timer(STEP_TIMEOUT_MS, () => {
        this.waiting.delete(id);
        resolve(err(`${method} timed out`));
      });
      this.waiting.set(id, (reply) => {
        cancel();
        this.waiting.delete(id);
        resolve(reply.error === undefined ? ok(reply.result) : err(`${method} was refused`));
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One page of the Chrome: evaluates expressions on it. */
type Page = {
  readonly eval: (expression: string) => Promise<string | null>;
  readonly navigate: (url: string) => Promise<boolean>;
};

const ContextReply = z.object({ browserContextId: z.string() });

/**
 * Opens the page in a new browser context, which Chrome keeps in memory: the session storage
 * and the history of the sign-in never reach the profile on disk, launched or attached.
 */
async function openPage(cdp: Cdp, origin: string): Promise<Page | null> {
  const made = await cdp.call("Target.createBrowserContext", {});
  const context = ContextReply.safeParse(made.ok ? made.value : null);
  if (!context.success) return null;
  const target = await cdp.call("Target.createTarget", { url: origin, ...context.data });
  const targetId = TargetReply.safeParse(target.ok ? target.value : null);
  if (!targetId.success) return null;
  const attached = await cdp.call("Target.attachToTarget", {
    targetId: targetId.data.targetId,
    flatten: true,
  });
  const session = SessionReply.safeParse(attached.ok ? attached.value : null);
  if (!session.success) return null;
  const sessionId = session.data.sessionId;
  return {
    navigate: async (url) => (await cdp.call("Page.navigate", { url }, sessionId)).ok,
    eval: async (expression) => {
      const reply = await cdp.call(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        sessionId,
      );
      const value = EvalReply.safeParse(reply.ok ? reply.value : null);
      return value.success && typeof value.data.result.value === "string"
        ? value.data.result.value
        : null;
    },
  };
}

async function waitFor<T>(io: SigninIo, probe: () => Promise<T | null>): Promise<T | null> {
  for (let waited = 0; waited <= STEP_TIMEOUT_MS; waited += POLL_MS) {
    const got = await probe();
    if (got !== null) return got;
    await io.clock.sleep(POLL_MS);
  }
  return null;
}

/** The websocket URL of the browser behind a debugging URL. */
async function browserSocket(io: SigninIo, debugging: string): Promise<string | null> {
  try {
    const res = await io.fetch(`${debugging.replace(/\/$/, "")}/json/version`, {
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = z.object({ webSocketDebuggerUrl: z.string() }).safeParse(await res.json());
    return body.success ? body.data.webSocketDebuggerUrl : null;
  } catch {
    return null;
  }
}

/** The debugging port Chrome writes to the first line of its profile's DevToolsActivePort file. */
async function waitForPort(clock: Clock, file: string): Promise<string | null> {
  for (let waited = 0; waited <= STEP_TIMEOUT_MS; waited += POLL_MS) {
    const first = existsSync(file) ? (readFileSync(file, "utf8").split("\n")[0]?.trim() ?? "") : "";
    if (/^\d+$/.test(first)) return first;
    await clock.sleep(POLL_MS);
  }
  return null;
}

/** Starts a headless Chrome on a fresh temporary profile and returns its debugging URL. */
function chromeStarter(
  clock: Clock,
  env: Readonly<Record<string, string | undefined>>,
): SigninIo["startChrome"] {
  return async (binary) => {
    const profile = devdTemp("staging-signin", pidOwner(), { env });
    const stringEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) if (value !== undefined) stringEnv[key] = value;
    const child = spawnDetached(
      [
        binary,
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { env: stringEnv, cwd: profile },
    );
    const stop = () => {
      killGroup(child.pid);
      rmSync(profile, { recursive: true, force: true });
    };
    const port = await waitForPort(clock, join(profile, "DevToolsActivePort"));
    if (port === null) {
      stop();
      return fail("chrome", "the Chrome did not start with a debugging port");
    }
    child.unref();
    return ok({ url: `http://127.0.0.1:${port}`, stop });
  };
}

async function postSignIn(
  io: SigninIo,
  secret: string,
  opts: SigninOptions,
): Promise<Result<z.infer<typeof SignInReply>, string>> {
  let res: Response;
  try {
    res = await io.fetch(`${io.api}/auth/staging-agent-sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Staging-Agent-Secret": secret },
      body: JSON.stringify({ email: opts.email, caller: opts.caller }),
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
  } catch {
    return fail("sign-in", "the call did not complete");
  }
  if (res.status !== 200) return fail("sign-in", `the API answered HTTP ${res.status}`);
  const body = SignInReply.safeParse(await res.json().catch(() => null));
  return body.success ? ok(body.data) : fail("sign-in", "the reply had no sign-in link and expiry");
}

/** Removes the two session keys: the only sign-out. */
async function signOut(io: SigninIo, page: Page, origin: string): Promise<boolean> {
  const loaded = await waitFor(io, async () =>
    (await page.eval("location.origin + '|' + document.readyState")) === `${origin}|complete`
      ? true
      : null,
  );
  if (loaded === null) return false;
  const removals = [io.storageKeys.access, io.storageKeys.refresh].map(
    (k) => `localStorage.removeItem(${JSON.stringify(k)})`,
  );
  return (await page.eval(`${removals.join(";")};"cleared"`)) === "cleared";
}

/** Waits until the app has left /auth/magic with a session; returns the access token. */
function waitForSession(io: SigninIo, page: Page, origin: string): Promise<string | null> {
  const key = JSON.stringify(io.storageKeys.access);
  const state = `JSON.stringify({p: location.pathname, o: location.origin, t: localStorage.getItem(${key})})`;
  return waitFor(io, async () => {
    const text = await page.eval(state);
    const seen = PageState.safeParse(text === null ? null : parseJson(text));
    const done = seen.success && seen.data.o === origin && !seen.data.p.startsWith("/auth/magic");
    return done && seen.data.t ? seen.data.t : null;
  });
}

async function whoAmI(
  io: SigninIo,
  token: string,
): Promise<Result<{ email: string; isGuest: boolean }, string>> {
  let me: Response;
  try {
    me = await io.fetch(`${io.api}/auth/me`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
  } catch {
    return fail("auth-me", "the call did not complete");
  }
  if (me.status !== 200) return fail("auth-me", `the API answered HTTP ${me.status}`);
  const who = MeReply.safeParse(await me.json().catch(() => null));
  if (!who.success) return fail("auth-me", "the reply had no email and is_guest");
  if (who.data.is_guest) return fail("guest", "the account is a guest");
  return ok({ email: who.data.email, isGuest: who.data.is_guest });
}

/** Drives the page through sign-out, the sign-in link and the `/auth/me` check. */
async function drive(
  io: SigninIo,
  cdp: Cdp,
  link: URL,
): Promise<Result<{ email: string; isGuest: boolean }, string>> {
  const page = await openPage(cdp, link.origin);
  if (page === null) return fail("devtools", "no page was opened");
  if (!(await signOut(io, page, link.origin))) {
    return fail("sign-out", "the session keys were not removed");
  }
  if (!(await page.navigate(link.href)))
    return fail("navigate", "the page did not open the sign-in link");
  const token = await waitForSession(io, page, link.origin);
  if (token === null) return fail("magic", "the app did not leave /auth/magic with a session");
  return whoAmI(io, token);
}

/** What the arguments allow, checked before any request: the Chrome binary, the --web origin. */
function checkInputs(
  io: SigninIo,
  opts: SigninOptions,
): Result<{ binary: string | null; web: URL | null }, string> {
  if (!checkEmail(opts.email, io.bases))
    return fail("email", "not a plus-address of an allowed base");
  const api = parseUrl(io.api);
  if (api === null || !io.stagingHost(api)) return fail("host", "not the staging API host");
  const web = io.web === null ? null : parseUrl(io.web);
  if (io.web !== null && web === null) return fail("host", "the --web value is not a URL");
  if (!opts.launch) return ok({ binary: null, web });
  const binary = io.env.CHROME_BIN || io.which("google-chrome") || io.which("chromium") || null;
  return binary === null
    ? fail(
        "chrome",
        "no Chrome binary: set CHROME_BIN or put google-chrome or chromium on the path",
      )
    : ok({ binary, web });
}

/** Starts the Chrome (--launch) or takes the given debugging URL, and opens the DevTools socket. */
async function connect(
  io: SigninIo,
  binary: string | null,
  cdpUrl: string | null,
): Promise<Result<{ cdp: Cdp; launched: Launched | null }, string>> {
  let launched: Launched | null = null;
  if (binary !== null) {
    const started = await io.startChrome(binary);
    if (!started.ok) return started;
    launched = started.value;
  }
  const debugging = launched?.url ?? cdpUrl;
  const socket = debugging === null ? null : await browserSocket(io, debugging);
  const cdp = socket === null ? null : await Cdp.open(socket, io.clock);
  if (cdp === null) {
    launched?.stop();
    return fail("devtools", "no connection to the Chrome debugging endpoint");
  }
  return ok({ cdp, launched });
}

/** Signs the Chrome in. Every failure names its step and holds no secret, token or link. */
async function signIn(io: SigninIo, opts: SigninOptions): Promise<Result<SigninOutcome, string>> {
  const inputs = checkInputs(io, opts);
  if (!inputs.ok) return inputs;
  const secret = await io.secret();
  if (!secret.ok) return fail("secret", secret.error);
  const reply = await postSignIn(io, secret.value, opts);
  if (!reply.ok) return reply;
  const link = parseUrl(reply.value.signin_url);
  if (link === null) return fail("sign-in", "the sign-in link is not a URL");
  if (inputs.value.web !== null && link.origin !== inputs.value.web.origin) {
    return fail("sign-in", "the sign-in link is not on the --web origin");
  }

  const connected = await connect(io, inputs.value.binary, opts.cdp);
  if (!connected.ok) return connected;
  const { cdp, launched } = connected.value;
  try {
    const driven = await drive(io, cdp, link);
    if (!driven.ok) launched?.stop();
    return driven.ok
      ? ok({
          ...driven.value,
          expiresAt: String(reply.value.expires_at),
          debuggingUrl: launched?.url ?? null,
        })
      : driven;
  } finally {
    cdp.close();
  }
}

const Flags = z.strictObject({
  email: z.string().min(1),
  caller: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default("devd"),
  cdp: z.string().min(1).optional(),
  web: z.string().min(1).optional(),
  launch: z.boolean().optional(),
});

type SigninConfig = {
  readonly secret_project: string;
  readonly bases: readonly string[];
  readonly api: string;
  readonly secret_id: string;
  readonly storage_keys: { readonly access: string; readonly refresh: string };
};

function realIo(deps: CliDeps, web: string | null, config: SigninConfig): SigninIo {
  return {
    fetch,
    secret: async () => {
      const read = await metadataSecretReader(
        fetch,
        deps.env,
        config.secret_project,
      )(config.secret_id);
      if (!read.ok) return read;
      const value = read.value.trim();
      return value === "" ? err("the secret is empty") : ok(value);
    },
    clock: deps.clock,
    startChrome: chromeStarter(deps.clock, deps.env),
    which: (command) => deps.which(command, deps.env.PATH ?? ""),
    env: deps.env,
    stagingHost: onlyHostOf(config.api),
    api: config.api,
    secretId: config.secret_id,
    storageKeys: config.storage_keys,
    bases: config.bases,
    web,
  };
}

/** The real io, from the machine's config.json; a machine with no staging_signin entry fails. */
function realIoOf(deps: CliDeps, web: string | null): Result<SigninIo, string> {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) return fail("config", describeConfigError(config.error));
  const signin = config.value.staging_signin;
  if (signin === undefined)
    return fail("config", "config.json has no staging_signin entry (secret_project and bases)");
  const { api, secret_id, storage_keys } = signin;
  if (api === undefined) return err("set staging_signin.api in config.json");
  if (secret_id === undefined) return err("set staging_signin.secret_id in config.json");
  if (storage_keys === undefined) return err("set staging_signin.storage_keys in config.json");
  return ok(realIo(deps, web, { ...signin, api, secret_id, storage_keys }));
}

/** `devd staging-signin`. The io is the real one unless a test passes its own. */
export async function stagingSigninCommand(
  args: readonly string[],
  deps: CliDeps,
  io?: SigninIo,
): Promise<number> {
  if (args.includes("--help")) {
    deps.out(`${USAGE}\n`);
    return EXIT_OK;
  }
  const parsed = parseFlags(
    args,
    {
      email: { type: "string" },
      caller: { type: "string" },
      cdp: { type: "string" },
      web: { type: "string" },
      launch: { type: "boolean" },
    },
    Flags,
  );
  if (!parsed.ok) {
    deps.err(`devd staging-signin: ${parsed.error}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const { email, caller, cdp, launch, web } = parsed.value;
  if ((cdp === undefined) === (launch !== true)) {
    deps.err(`devd staging-signin: give exactly one of --cdp and --launch\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const ready = io === undefined ? realIoOf(deps, web ?? null) : ok(io);
  if (!ready.ok) {
    deps.err(`devd staging-signin: ${ready.error}\n`);
    return EXIT_FAIL;
  }
  const done = await signIn(ready.value, {
    email,
    caller,
    cdp: cdp ?? null,
    launch: launch === true,
  });
  if (!done.ok) {
    deps.err(`devd staging-signin: ${done.error}\n`);
    return EXIT_FAIL;
  }
  const lines = [
    `email: ${done.value.email}`,
    `is_guest: ${done.value.isGuest}`,
    `expires_at: ${done.value.expiresAt}`,
    ...(done.value.debuggingUrl === null ? [] : [`debugging_url: ${done.value.debuggingUrl}`]),
  ];
  deps.out(`${lines.join("\n")}\n`);
  return EXIT_OK;
}
