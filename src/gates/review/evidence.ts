import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import { EvidenceAccessIdentity, type SpecEvidenceTarget } from "../../core/config.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";

export const EVIDENCE_SERVER = "devd_evidence";
const TOOL = "read_environment_evidence";
export const EVIDENCE_TOOL_NAME = `mcp__${EVIDENCE_SERVER}__${TOOL}`;
const MAX_CREDENTIAL = 4_096;
const MAX_RESPONSE = 24_576;
const LOOKUP_TIMEOUT_MS = 8_000;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RequestId = z.string().regex(REQUEST_ID);
const Operation = z.enum(["deployment", "configuration", "logs", "runbook"]);
const Lookup = z.strictObject({ operation: Operation, request: RequestId.optional() });
const Credential = z.strictObject({
  access_identity: EvidenceAccessIdentity,
  token: z
    .string()
    .regex(/^[A-Za-z0-9._~+/=-]+$/)
    .max(4_000),
});
const Observation = z.strictObject({
  revision: z.string().min(1).max(256),
  reference: z.string().min(1).max(512),
  observation: z.string().max(8_192).optional(),
});
const Rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

const tool = {
  name: TOOL,
  description:
    "Read approved deployment metadata, diagnostic configuration, a specific request log, or the runbook for the authorized environment. For logs, include the exact request reference.",
  inputSchema: {
    type: "object",
    properties: {
      operation: { type: "string", enum: Operation.options },
      request: { type: "string", pattern: REQUEST_ID.source },
    },
    required: ["operation"],
    additionalProperties: false,
  },
};
const Call = z.strictObject({
  name: z.literal(TOOL),
  arguments: Lookup,
  _meta: z.record(z.string(), z.unknown()).optional(),
});

type Scope = {
  readonly environment: string;
  readonly target: SpecEvidenceTarget;
  readonly credentialPath: string;
  readonly sourcePaths: readonly string[];
  readonly logger: Logger;
  readonly isCurrent: () => boolean;
};

export type EvidenceConnection = {
  readonly url: string;
  readonly discovered: () => boolean;
};
type Bridge = EvidenceConnection & {
  readonly close: () => void;
  readonly reads: () => readonly EvidenceRead[];
};

function within(root: string, path: string): boolean {
  const child = relative(root, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function readCredential(scope: Scope): Result<string, string> {
  let fd: number | undefined;
  try {
    const path = realpathSync(scope.credentialPath);
    if (scope.sourcePaths.some((root) => within(root, path)))
      return err("the reviewer credential must be outside the review source directories");
    fd = openSync(
      scope.credentialPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      return err("the reviewer credential must be an owner-only regular file");
    const buffer = Buffer.alloc(MAX_CREDENTIAL + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > MAX_CREDENTIAL) return err("the reviewer credential is too large");
    const parsed = Credential.safeParse(JSON.parse(buffer.subarray(0, size).toString("utf8")));
    if (!parsed.success || parsed.data.access_identity !== scope.target.access_identity)
      return err("the reviewer credential does not match the configured evidence access identity");
    return ok(parsed.data.token);
  } catch {
    return err("cannot read the approved reviewer credential");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const body = response.body?.getReader();
  if (body === undefined) return undefined;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await body.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_RESPONSE) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await body.cancel().catch(() => {});
  }
}

type LookupStatus = "ok" | "denied" | "missing" | "unavailable" | "invalid" | "revoked";
type ToolResult = {
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly isError: boolean;
};

type LookupResult = {
  readonly status: LookupStatus;
  readonly text: string;
  readonly observation?: z.infer<typeof Observation>;
};
export type EvidenceRead = {
  readonly operation: z.infer<typeof Operation>;
  readonly status: LookupStatus;
  readonly request?: string;
  readonly revision?: string;
  readonly reference?: string;
  readonly observation?: string;
};
const revoked: LookupResult = {
  status: "revoked",
  text: "The approved review evidence binding changed.",
};

async function interpretResponse(
  response: Response,
  label: string,
  unavailable: LookupResult,
): Promise<LookupResult> {
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403)
      return {
        status: "denied",
        text: `Permission denied for ${label} (HTTP ${response.status}).`,
      };
    if (response.status === 404)
      return { status: "missing", text: `No matching ${label} was found.` };
    return unavailable;
  }
  const proof = Observation.safeParse(await boundedJson(response));
  return proof.success
    ? { status: "ok", text: "", observation: proof.data }
    : { status: "invalid", text: `The approved source returned invalid ${label}.` };
}

function redactEvidenceObservation(
  fact: z.infer<typeof Observation> | undefined,
  redact: (value: string) => string,
) {
  if (fact === undefined) return undefined;
  return {
    revision: redact(fact.revision),
    reference: redact(fact.reference),
    ...(fact.observation === undefined ? {} : { observation: redact(fact.observation) }),
  };
}

function readTools(
  scope: Scope,
  token: string,
  signal: AbortSignal,
  current: () => boolean,
  reads: EvidenceRead[],
) {
  const read = async ({ operation, request }: z.infer<typeof Lookup>): Promise<LookupResult> => {
    const label = `${operation} evidence in ${scope.environment}`;
    const unavailable: LookupResult = {
      status: "unavailable",
      text: `The approved source for ${label} could not be read.`,
    };
    if ((operation === "logs") !== (request !== undefined))
      return { status: "invalid", text: "Only request-log evidence requires a request reference." };
    const url = new URL(`/${scope.environment}/${operation}`, scope.target.origin);
    if (request !== undefined) url.searchParams.set("request", request);
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]),
      });
      return await interpretResponse(response, label, unavailable);
    } catch {
      return unavailable;
    }
  };
  return async (lookup: z.infer<typeof Lookup>): Promise<ToolResult> => {
    const result = current() ? await read(lookup) : revoked;
    const { status, text, observation } = current() ? result : revoked;
    const redact = (value: string) => value.replaceAll(token, "[redacted]");
    const fact = redactEvidenceObservation(observation, redact);
    if (reads.length < 128)
      reads.push({
        operation: lookup.operation,
        status,
        ...(lookup.request === undefined ? {} : { request: redact(lookup.request) }),
        ...fact,
      });
    scope.logger.log({
      kind: "spec_evidence",
      environment: scope.environment,
      operation: lookup.operation,
      request_lookup: lookup.request !== undefined,
      status,
    });
    return {
      content: [
        {
          type: "text",
          text:
            fact === undefined
              ? redact(text)
              : JSON.stringify({ environment: scope.environment, ...fact }),
        },
      ],
      isError: status !== "ok",
    };
  };
}

const ProtocolVersion = z.object({
  protocolVersion: z.enum(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]),
});

function evidenceRpc(lookup: ReturnType<typeof readTools>, current: () => boolean) {
  let initialized = false;
  let discovered = false;
  const read = async (
    params: unknown,
    respond: (result: unknown) => Response,
    refuse: (code: number, message: string) => Response,
  ) => {
    const call = Call.safeParse(params);
    if (!call.success) return refuse(-32602, "Only approved evidence lookups are available.");
    const result = await lookup(call.data.arguments);
    return current() ? respond(result) : refuse(-32000, revoked.text);
  };
  const handle = async ({ id, method, params }: z.infer<typeof Rpc>): Promise<Response> => {
    if (id === undefined) return new Response(null, { status: 202 });
    const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const refuse = (code: number, message: string) =>
      Response.json({ jsonrpc: "2.0", id, error: { code, message } });
    const unavailable = () => refuse(-32601, "This bridge only offers the approved evidence read.");
    switch (method) {
      case "initialize": {
        initialized = true;
        const version = ProtocolVersion.safeParse(params);
        return respond({
          protocolVersion: version.success ? version.data.protocolVersion : "2025-11-25",
          serverInfo: { name: EVIDENCE_SERVER, version: "1.0.0" },
          capabilities: { tools: {} },
        });
      }
      case "ping":
        return respond({});
      case "tools/list":
        if (!initialized) return unavailable();
        discovered = true;
        return respond({ tools: [tool] });
      case "tools/call":
        return discovered ? read(params, respond, refuse) : unavailable();
      default:
        return unavailable();
    }
  };
  return { handle, discovered: () => discovered && current() };
}

export function openEvidenceBridge(scope: Scope): Result<Bridge, string> {
  if (!scope.isCurrent()) return err("the approved review evidence binding changed");
  const credential = readCredential(scope);
  if (!credential.ok) return credential;
  const abort = new AbortController();
  const current = () => {
    if (!abort.signal.aborted && !scope.isCurrent()) abort.abort();
    return !abort.signal.aborted;
  };
  if (!current()) return err("the approved review evidence binding changed");
  const reads: EvidenceRead[] = [];
  const rpc = evidenceRpc(
    readTools(scope, credential.value, abort.signal, current, reads),
    current,
  );
  const path = `/${randomBytes(24).toString("hex")}`;
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: 16_384,
      async fetch(request) {
        if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
        if (request.headers.has("origin")) return new Response(null, { status: 403 });
        if (request.method !== "POST") return new Response(null, { status: 405 });
        if (!current()) return new Response(null, { status: 403 });
        const parsed = Rpc.safeParse(await request.json().catch(() => null));
        if (!parsed.success) return new Response(null, { status: 400 });
        if (!current()) return new Response(null, { status: 403 });
        return rpc.handle(parsed.data);
      },
    });
    return ok({
      url: `http://127.0.0.1:${server.port}${path}`,
      discovered: rpc.discovered,
      reads: () => reads.slice(),
      close: () => {
        abort.abort();
        server.stop(true);
      },
    });
  } catch {
    abort.abort();
    return err("cannot start the local spec evidence connection");
  }
}
