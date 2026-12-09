// precedent sign-in (A4): OAuth 2.1 authorisation code with PKCE through the person's browser and a loopback listener,
// then one call to the route to learn the workspace, then the profile in credentials.json, then the first sync.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";
import {
  C1, C2, C3, C4, C5, C6, C6_NO_COPY, C7, C8, C9, C10, C27, C63C, C67, C67_NO_SIGN_IN, C67_NO_WORKSPACE, C67_WIDER_ACCESS, C68,
  CLIENT_NAME, CLIENT_NAME_ON, NOT_FOUND, clean,
} from "./copy.mjs";
import { insideGitRepository, isWorkspaceId, parseTokenAnswer, profileKey, readCredentials, sameOrigin, updateCredentials, type Profile, type TokenAnswer } from "./credentials.mjs";
import { dateInWords } from "./dates.mjs";
import { request, revokeToken } from "./http.mjs";
import { HTTP_TIMEOUT_MS, REASON_MAX_CHARS, SIGN_IN_TIMEOUT_MS } from "./limits.mjs";
import { commandLog, errorCode, type CommandLog } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, deploymentHost, homeDir, profileDir, type Env } from "./paths.mjs";
import { colourOn, line } from "./style.mjs";
import { syncProfile, type SyncOptions, type SyncResult } from "./sync.mjs";
import type { Output } from "./terminal.mjs";

export const DEFAULT_DEPLOYMENT = "https://precedent.biz";
/** The scope sign-in asks for and accepts. Exported for the index evaluation's placeholder profile (GH-857). */
export const SCOPE = "decisions:read";

/** GH-1049: a workspace hint reaches the approval page only as a UUID; anything else is dropped. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SignInOptions = {
  /** The --deployment value; https://precedent.biz when absent. */
  deployment?: string;
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  now?: () => Date;
  /** Opens the address; resolves false when the browser could not be started. */
  openBrowser?: (url: string) => boolean | Promise<boolean>;
  timeoutMs?: number;
  hostname?: string;
  platform?: NodeJS.Platform;
  /** How long to wait for the credentials lock; tests shorten it. */
  lockWaitMs?: number;
  /** Passed to the first sync (GH-860 settled detail 26); tests use it to take FTS5 away. */
  sync?: Pick<SyncOptions, "fts5" | "nodeVersion">;
  /** GH-1049: the workspace the repository uses, so the approval page starts on it. Ignored unless it is a UUID. */
  workspaceHint?: string;
  /** Called once the profile is stored, with the workspace the person approved (GH-1049). */
  onSignedIn?: (workspace: { id: string; name: string }) => void;
};

/** The deployment's origin, or null when the address is not https, or http on loopback, or has more than an origin (settled detail 21). */
export function parseDeployment(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.origin;
}

/** `Precedent CLI on <host>`, cut to 40 (A3.3). */
export function clientName(hostname: string): string {
  const host = hostname.replace(/\.(?:local|lan)$/i, "").replace(/[^A-Za-z0-9.-]/g, "");
  return host ? CLIENT_NAME_ON(host).slice(0, 40) : CLIENT_NAME;
}

/** Opens the address with the platform's opener, without a shell (A4 step 7). */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [command, args] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

type Metadata = { authorizationEndpoint: string; tokenEndpoint: string; registrationEndpoint: string; revocationEndpoint: string };

/** A2 step 2: the issuer is the origin, every endpoint is on it, and S256 is offered. */
function checkMetadata(value: unknown, origin: string): Metadata | null {
  const m = value as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || m.issuer !== origin) return null;
  const endpoints = [m.authorization_endpoint, m.token_endpoint, m.registration_endpoint, m.revocation_endpoint];
  if (!endpoints.every((e) => typeof e === "string" && sameOrigin(e, origin))) return null;
  if (!Array.isArray(m.code_challenge_methods_supported) || !m.code_challenge_methods_supported.includes("S256")) return null;
  const [authorizationEndpoint, tokenEndpoint, registrationEndpoint, revocationEndpoint] = endpoints as string[];
  return { authorizationEndpoint, tokenEndpoint, registrationEndpoint, revocationEndpoint };
}

type Respond = (status: number, text: string) => Promise<void>;
type Callback = { kind: "code"; code: string; respond: Respond } | { kind: "error"; reason: string; respond: Respond } | { kind: "timeout" };

function sameState(given: string | null, expected: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The loopback listener on 127.0.0.1 (A4 steps 3 and 8). Only the first /callback with the right state and a code or an
 * error ends the wait; every other request gets a plain page and the wait goes on. That callback's response is held
 * until the sign-in has finished, so its page can say how it ended.
 */
async function openListener(state: string) {
  let waiting = true;
  let deliver!: (c: Callback) => void;
  const delivered = new Promise<Callback>((resolve) => { deliver = resolve; });
  const page = (res: ServerResponse): Respond => (status, text) => new Promise<void>((resolve) => {
    res.once("close", () => resolve());
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", Connection: "close" });
    res.end(text, () => resolve());
  });
  const server = createServer((req, res) => {
    const send = page(res);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      return void send(404, NOT_FOUND);
    }
    if (url.pathname !== "/callback") return void send(404, NOT_FOUND);
    if (!waiting || !sameState(url.searchParams.get("state"), state)) return void send(400, C5);
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (error === null && !code) return void send(400, C5);
    waiting = false;
    deliver(error !== null ? { kind: "error", reason: url.searchParams.get("error_description") || error, respond: send } : { kind: "code", code: code as string, respond: send });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    wait(timeoutMs: number): Promise<Callback> {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<Callback>((resolve) => {
        timer = setTimeout(() => { waiting = false; resolve({ kind: "timeout" }); }, timeoutMs);
      });
      return Promise.race([delivered, timeout]).finally(() => clearTimeout(timer));
    },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

const base64url = (b: Buffer) => b.toString("base64url");

export async function signIn(o: SignInOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const log = commandLog(cacheDir(o.env, platform), "sign-in", o.cliVersion, now, o.env);
  try {
    return await run(o, log, now, platform);
  } catch (err) {
    await log.error(o.stderr, errorCode(err));
    return 1;
  }
}

async function run(o: SignInOptions, log: CommandLog, now: () => Date, platform: NodeJS.Platform): Promise<number> {
  const errOn = colourOn(o.stderr, o.env);
  const outOn = colourOn(o.stdout, o.env);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);
  const failed = async (text: string, code: string) => {
    err(text);
    await log.line("failed", code);
    return 6;
  };

  // 1. The deployment, then the local checks, all before any network call (settled details 21, 26 and 37).
  const given = o.deployment ?? DEFAULT_DEPLOYMENT;
  const origin = parseDeployment(given);
  if (!origin) {
    err(C63C(given));
    return 2;
  }
  const config = configDir(o.env, platform);
  if ((await readCredentials(config, platform)).state === "insecure") {
    err(C27(credentialsPath(config)));
    return 3;
  }
  if (await insideGitRepository(config, homeDir(o.env))) {
    err(C68(config));
    return 1;
  }

  // 2. Metadata.
  let metadata: Metadata | null = null;
  try {
    const answer = await request(`${origin}/.well-known/oauth-authorization-server`, { cliVersion: o.cliVersion });
    if (answer.status === 200) metadata = checkMetadata(answer.json, origin);
  } catch {
    metadata = null;
  }
  if (!metadata) return failed(C9(origin), "metadata");

  // 3 and 5. PKCE and state, then the listener, bound before the client is registered.
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(32));
  const listener = await openListener(state);
  try {
    const redirectUri = `http://127.0.0.1:${listener.port}/callback`;

    // 4. Registration: a new client each time, because the port is part of the registered redirect.
    let clientId = "";
    let registered = 0;
    try {
      const answer = await request(metadata.registrationEndpoint, {
        cliVersion: o.cliVersion,
        json: {
          client_name: clientName(o.hostname ?? osHostname()),
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          software_id: "precedent-cli",
          software_version: o.cliVersion,
        },
      });
      registered = answer.status;
      const id = (answer.json as { client_id?: unknown } | undefined)?.client_id;
      if (answer.status === 201 && typeof id === "string" && id) clientId = id;
    } catch {
      registered = 0;
    }
    if (!clientId) return registered === 429 ? failed(C10, "rate_limited") : failed(C9(origin), "registration");

    // 6 and 7. The consent page in the browser.
    const authorize = new URL(metadata.authorizationEndpoint);
    const params: Record<string, string> = { client_id: clientId, redirect_uri: redirectUri, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state, scope: SCOPE };
    // GH-1049: the approval page starts its Workspace select on the repository's workspace. A hint that is not a UUID
    // is dropped, so nothing else can reach the page through it.
    if (o.workspaceHint && UUID.test(o.workspaceHint)) params.workspace_hint = o.workspaceHint;
    for (const [k, v] of Object.entries(params)) authorize.searchParams.set(k, v);
    const url = authorize.toString();
    const waiting = listener.wait(o.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    err(C1(deploymentHost(origin), url));
    // Not awaited: the browser's callback arrives while the opener may still be running.
    void Promise.resolve()
      .then(() => (o.openBrowser ?? ((u: string) => openInBrowser(u, platform)))(url))
      .then((opened) => { if (!opened) err(C2); }, () => err(C2));

    // 8. Wait for the callback.
    const callback = await waiting;
    if (callback.kind === "timeout") {
      err(C7);
      await log.line("timeout");
      return 8;
    }
    if (callback.kind === "error") {
      await callback.respond(200, C4);
      err(C8(clean(callback.reason).slice(0, REASON_MAX_CHARS)));
      await log.line("denied");
      return 8;
    }

    // 9 to 11. From here a failure shows C-4 in the browser and revokes whatever was just issued, so no orphan stays live.
    const issued: string[] = [];
    let stored = false;
    let responded = false;
    const respond = async (status: number, text: string) => {
      if (responded) return;
      responded = true;
      await callback.respond(status, text);
    };
    const revokeIssued = async () => {
      if (!stored) for (const token of issued) await revokeToken(metadata.revocationEndpoint, token, clientId, o.cliVersion);
    };
    const notFinished = async (text: string, exit: number, logged?: { outcome: string; code: string }) => {
      await respond(200, C4);
      err(text);
      await revokeIssued();
      if (logged) await log.line(logged.outcome, logged.code);
      return exit;
    };

    try {
      let tokens: TokenAnswer | null = null;
      let scope: unknown;
      try {
        const answer = await request(metadata.tokenEndpoint, {
          cliVersion: o.cliVersion,
          form: { grant_type: "authorization_code", code: callback.code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier },
        });
        const answeredAt = now();
        const t = (answer.json ?? {}) as { access_token?: unknown; refresh_token?: unknown; scope?: unknown };
        for (const token of [t.refresh_token, t.access_token]) if (typeof token === "string" && token) issued.push(token);
        scope = t.scope;
        if (answer.status === 200) tokens = parseTokenAnswer(answer.json, answeredAt);
      } catch {
        tokens = null;
      }
      if (!tokens) return notFinished(C67(C67_NO_SIGN_IN), 6, { outcome: "failed", code: "token" });
      if (scope !== SCOPE) return notFinished(C67(C67_WIDER_ACCESS), 6, { outcome: "failed", code: "scope" });

      // 10. Learn the workspace from one call to the route (settled detail 2).
      let workspace: { id: string; slug: string; name: string } | null = null;
      try {
        const answer = await request(`${origin}/api/cli/index`, { cliVersion: o.cliVersion, headers: { Authorization: `Bearer ${tokens.accessToken}` }, timeoutMs: HTTP_TIMEOUT_MS });
        const w = (answer.json as { workspace?: Record<string, unknown> } | undefined)?.workspace;
        if (answer.status === 200 && w && isWorkspaceId(w.id) && typeof w.slug === "string" && typeof w.name === "string") workspace = { id: w.id, slug: w.slug, name: w.name };
      } catch {
        workspace = null;
      }
      if (!workspace) return notFinished(C67(C67_NO_WORKSPACE), 6, { outcome: "failed", code: "workspace" });

      // A sign-in that replaces one for the same deployment and workspace revokes the old refresh token first, outside the lock.
      const key = profileKey(origin, workspace.id);
      log.profile(key);
      const before = await readCredentials(config, platform);
      if (before.state === "insecure") return notFinished(C27(credentialsPath(config)), 3);
      const old = before.state === "ok" ? before.credentials.profiles.find((p) => p.key === key) : undefined;
      if (old?.refreshToken && sameOrigin(old.revocationEndpoint, origin)) await revokeToken(old.revocationEndpoint, old.refreshToken, old.clientId, o.cliVersion);

      const profile: Profile = {
        key,
        deployment: origin,
        workspaceId: workspace.id.toLowerCase(),
        workspaceSlug: workspace.slug,
        workspaceName: workspace.name,
        clientId,
        redirectUri,
        tokenEndpoint: metadata.tokenEndpoint,
        revocationEndpoint: metadata.revocationEndpoint,
        accessToken: tokens.accessToken,
        accessExpiresAt: tokens.expiresAt,
        refreshToken: tokens.refreshToken,
        scope: SCOPE,
        signedInAt: now().toISOString(),
        refusedAt: null,
      };
      const written = await updateCredentials(config, (current) => {
        const profiles = [...current.profiles];
        const at = profiles.findIndex((p) => p.key === key);
        if (at >= 0) profiles[at] = profile;
        else profiles.push(profile);
        return { ...current, profiles };
      }, { platform, waitMs: o.lockWaitMs });
      if (written === "insecure") return notFinished(C27(credentialsPath(config)), 3);
      if (written === "busy") {
        await respond(200, C4);
        await revokeIssued();
        await log.error(o.stderr, "credentials_lock");
        return 1;
      }

      stored = true;
      // GH-1049: the workspace the person approved, before the first sync, so setup can say which one when the
      // repository uses another.
      o.onSignedIn?.({ id: workspace.id.toLowerCase(), name: workspace.name });
      await respond(200, C3(workspace.name));

      // GH-860 settled detail 26: the first sync, as `sync --full` runs it for one profile. Its stdout is discarded
      // and its own message goes to stderr; the sign-in has succeeded whatever it ends in, unless Precedent refused it.
      let synced: SyncResult | null;
      try {
        synced = await syncProfile(profile, { ...o.sync, env: o.env, stdout: { write: () => true }, stderr: o.stderr, cliVersion: o.cliVersion, full: true, now, platform });
      } catch {
        synced = null;
      }
      if (synced?.exit === 7) {
        await log.line("signed_in", "no_copy");
        return 7;
      }
      if (synced?.outcome === "synced" && synced.items !== undefined && synced.syncedAt !== undefined) {
        const folder = resolve(profileDir(cacheDir(o.env, platform), origin, workspace.id));
        o.stdout.write(`${line("outcome", C6(workspace.name, synced.items, dateInWords(synced.syncedAt), folder), outOn)}\n`);
        await log.line("signed_in");
        return 0;
      }
      o.stdout.write(`${line("outcome", C6_NO_COPY(workspace.name), outOn)}\n`);
      await log.line("signed_in", "no_copy");
      return 0;
    } catch (error) {
      // An unexpected failure, reported by signIn as C-62: the browser still learns the sign-in did not finish.
      await respond(200, C4);
      await revokeIssued();
      throw error;
    }
  } finally {
    await listener.close();
  }
}
