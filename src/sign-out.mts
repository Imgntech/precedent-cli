// precedent sign-out (A5.6): revoke the profile's tokens, remove it from credentials.json and delete its folder.
import { rm } from "node:fs/promises";
import { C11, C11_LISTED, C11A, C12, C13, C13_NONE, C27, C68 } from "./copy.mjs";
import { insideGitRepository, readCredentials, sameOrigin, updateCredentials } from "./credentials.mjs";
import { revokeToken } from "./http.mjs";
import { commandLog, errorCode } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, homeDir, profileDir, type Env } from "./paths.mjs";
import { colourOn, line } from "./style.mjs";
import type { Output } from "./terminal.mjs";

export type SignOutOptions = {
  /** The --workspace value: a workspace name in any case, or its slug. */
  workspace?: string;
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** How long to wait for the credentials lock; tests shorten it. */
  lockWaitMs?: number;
};

export async function signOut(o: SignOutOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const config = configDir(o.env, platform);
  const log = commandLog(cache, "sign-out", o.cliVersion, now, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const outOn = colourOn(o.stdout, o.env);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);
  try {
    const read = await readCredentials(config, platform);
    if (read.state === "insecure") {
      err(C27(credentialsPath(config)));
      return 3;
    }
    if (await insideGitRepository(config, homeDir(o.env))) {
      err(C68(config));
      return 1;
    }
    const profiles = read.state === "ok" ? read.credentials.profiles : [];
    if (profiles.length === 0) {
      err(C13_NONE);
      return 2;
    }
    const names = (list: typeof profiles) => list.map((p) => p.workspaceName).join(", ");
    const word = o.workspace;
    const matches = word === undefined ? profiles : profiles.filter((p) => p.workspaceName.toLowerCase() === word.toLowerCase() || p.workspaceSlug === word);
    if (matches.length === 0) {
      err(C13(word ?? "", names(profiles)));
      return 2;
    }
    if (matches.length > 1) {
      err(C12(matches.length, names(matches)));
      return 2;
    }
    const [profile] = matches;
    log.profile(profile.key);

    // Revoke first, outside the credentials lock (settled detail 38): refresh token, then access token. Both are tried
    // even when the first fails. A stored endpoint off the deployment's origin is never sent a token, which also
    // leaves the access live, so it counts as a failed revocation.
    let revoked = false;
    if (sameOrigin(profile.revocationEndpoint, profile.deployment)) {
      const refresh = await revokeToken(profile.revocationEndpoint, profile.refreshToken, profile.clientId, o.cliVersion);
      const access = await revokeToken(profile.revocationEndpoint, profile.accessToken, profile.clientId, o.cliVersion);
      revoked = refresh && access;
    }
    const removed = await updateCredentials(config, (current) => ({ ...current, profiles: current.profiles.filter((p) => p.key !== profile.key) }), { platform, waitMs: o.lockWaitMs });
    if (removed === "insecure") {
      err(C27(credentialsPath(config)));
      return 3;
    }
    if (removed === "busy") {
      await log.error(o.stderr, "credentials_lock");
      return 1;
    }
    await rm(profileDir(cache, profile.deployment, profile.workspaceId), { recursive: true, force: true });
    o.stdout.write(`${line("outcome", C11(profile.workspaceName), outOn)}\n${line("progress", revoked ? C11_LISTED : C11A, outOn)}\n`);
    await log.line("signed_out", revoked ? undefined : "revoke_failed");
    return 0;
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  }
}
