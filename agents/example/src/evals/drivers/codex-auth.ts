// Codex CLI OAuth credential loader & atomic token refresher (`~/.codex/auth.json`).
// Uses Shannon's local Codex subscription login (no OPENAI_API_KEY needed), refreshing stale
// tokens through OpenAI's OAuth endpoint under an owner-aware filesystem lock with dead-PID
// recovery and private 0700/0600 staging. Never logs or includes raw tokens or raw OAuth error
// bodies in thrown errors.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { abortableSleep } from "./shared.ts";

export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const EXPIRY_SKEW_SECONDS = 300;
const FALLBACK_TTL_SECONDS = 3_600;
/** OAuth refresh request timeout (ms). */
const OAUTH_REFRESH_TIMEOUT_MS = 15_000;
/** Default lock wait exceeds the 15 s OAuth refresh timeout so live refreshers are never stolen. */
const DEFAULT_LOCK_TIMEOUT_MS = 20_000;
/** Grace period before treating a lock directory without owner.json as abandoned. */
const DEFAULT_OWNER_GRACE_MS = 2_000;
/** Hard staleness ceiling well past OAUTH_REFRESH_TIMEOUT_MS (for remote-host or hung PIDs). */
const DEFAULT_STALE_LOCK_MS = 60_000;

export interface CodexCredentials {
  accessToken: string;
  refreshToken?: string;
  accountId?: string;
  expiresAtSec?: number;
  authPath: string;
}

export interface CodexAuthOptions {
  authPath?: string;
  tokenUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  lockTimeoutMs?: number;
  /** Override grace period for ownerless lock dirs (testing). */
  ownerGraceMs?: number;
  /** Override hard staleness ceiling for locks (testing). */
  staleLockMs?: number;
  /** Override PID liveness probe (testing). */
  isPidAlive?: (pid: number) => boolean;
  env?: Record<string, string | undefined>;
  forceRefresh?: boolean;
  /** When forceRefresh is true, skip double-refresh if disk already holds a newer access token. */
  staleAccessToken?: string;
  signal?: AbortSignal;
}

interface ParsedAuthFile {
  raw: Record<string, unknown>;
  tokens: Record<string, unknown>;
  creds: CodexCredentials;
}

interface LockOwnerRecord {
  pid: number;
  host: string;
  token: string;
  createdAtMs: number;
}

export function resolveCodexAuthPath(opts: Pick<CodexAuthOptions, "authPath" | "env"> = {}): string {
  if (opts.authPath?.trim()) return opts.authPath.trim();
  const env = opts.env ?? process.env;
  const fromEnv = env.WRATHPLUS_CODEX_AUTH_PATH?.trim() || env.CODEX_AUTH_PATH?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".codex", "auth.json");
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractAccountIdFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  const auth = payload["https://api.openai.com/auth"];
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    return nonEmptyString((auth as Record<string, unknown>).chatgpt_account_id);
  }
  return undefined;
}

function extractExpFromJwt(token: string): number | undefined {
  const payload = decodeJwtPayload(token);
  const exp = payload?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : undefined;
}

function fallbackExpirySec(raw: Record<string, unknown>): number | undefined {
  const last = nonEmptyString(raw.last_refresh);
  if (!last) return undefined;
  const parsedMs = Date.parse(last);
  if (!Number.isFinite(parsedMs)) return undefined;
  return Math.floor(parsedMs / 1000) + FALLBACK_TTL_SECONDS;
}

function assertSafeAuthFile(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`Codex auth file not found at ${path} (run \`codex login\`)`);
    }
    throw new Error(`Codex auth file could not be inspected (${code ?? "error"})`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new Error("Codex auth file rejected (must be a regular non-linked file)");
  }
}

function readAuthFile(path: string): ParsedAuthFile {
  assertSafeAuthFile(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Codex auth file contains invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Codex auth file has invalid top-level structure");
  }
  const raw = parsed as Record<string, unknown>;
  const tokensRaw = raw.tokens;
  if (!tokensRaw || typeof tokensRaw !== "object" || Array.isArray(tokensRaw)) {
    throw new Error("Codex auth file is missing OAuth tokens (run `codex login`)");
  }
  const tokens = tokensRaw as Record<string, unknown>;
  const accessToken = nonEmptyString(tokens.access_token);
  if (!accessToken) {
    throw new Error("Codex auth file is missing an access token (run `codex login`)");
  }
  const refreshToken = nonEmptyString(tokens.refresh_token);
  const accountId = nonEmptyString(tokens.account_id) ?? extractAccountIdFromJwt(accessToken);
  const expiresAtSec = extractExpFromJwt(accessToken) ?? fallbackExpirySec(raw);

  return {
    raw,
    tokens,
    creds: { accessToken, refreshToken, accountId, expiresAtSec, authPath: path },
  };
}

function isFresh(creds: CodexCredentials, nowSec: number): boolean {
  if (creds.expiresAtSec === undefined) return true;
  return creds.expiresAtSec > nowSec + EXPIRY_SKEW_SECONDS;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function readLockOwner(ownerPath: string): LockOwnerRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(ownerPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const r = parsed as Record<string, unknown>;
    if (
      typeof r.pid !== "number" ||
      typeof r.host !== "string" ||
      typeof r.token !== "string" ||
      typeof r.createdAtMs !== "number"
    ) {
      return null;
    }
    return { pid: r.pid, host: r.host, token: r.token, createdAtMs: r.createdAtMs };
  } catch {
    return null;
  }
}

function isAbandonedLock(
  lockDir: string,
  ownerPath: string,
  opts: { ownerGraceMs: number; staleLockMs: number; isPidAlive: (pid: number) => boolean },
): boolean {
  let st;
  try {
    st = lstatSync(lockDir);
  } catch {
    return false;
  }
  const nowMs = Date.now();
  const owner = readLockOwner(ownerPath);
  if (!owner) {
    // Owner file may still be in the middle of being written by a live contender; wait grace period.
    return nowMs - st.mtimeMs >= opts.ownerGraceMs;
  }
  if (owner.host === hostname()) {
    // Known-live local PID: NEVER steal the lock regardless of elapsed age.
    return !opts.isPidAlive(owner.pid);
  }
  return nowMs - owner.createdAtMs >= opts.staleLockMs;
}

/** Atomically move an abandoned lock aside under a short-lived reclaim guard, re-verifying
 *  abandonment inside the guard so two contenders can never steal a freshly acquired live lock.
 *  Returns true only if the abandoned lock was actually removed. */
function reclaimAbandonedLock(
  lockDir: string,
  ownerPath: string,
  opts: { ownerGraceMs: number; staleLockMs: number; isPidAlive: (pid: number) => boolean },
): boolean {
  const reclaimLock = `${lockDir}.reclaim`;
  let acquired = false;
  try {
    mkdirSync(reclaimLock, { mode: 0o700 });
    acquired = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      try {
        const st = lstatSync(reclaimLock);
        if (Date.now() - st.mtimeMs >= opts.ownerGraceMs) {
          rmSync(reclaimLock, { recursive: true, force: true });
        }
      } catch {
        // Already gone.
      }
    }
    return false;
  }
  if (!acquired) return false;
  try {
    // Re-check abandonment while holding reclaimLock before touching lockDir.
    if (!isAbandonedLock(lockDir, ownerPath, opts)) return false;
    const graveyard = `${lockDir}.stale-${randomBytes(6).toString("hex")}`;
    try {
      renameSync(lockDir, graveyard);
    } catch {
      return false;
    }
    try {
      rmSync(graveyard, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    return true;
  } finally {
    try {
      rmSync(reclaimLock, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

async function withDirLock<T>(
  path: string,
  opts: {
    timeoutMs: number;
    ownerGraceMs: number;
    staleLockMs: number;
    isPidAlive: (pid: number) => boolean;
    signal?: AbortSignal;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = `${path}.wrathplus-refresh-lock`;
  const ownerPath = join(lockDir, "owner.json");
  const deadline = Date.now() + opts.timeoutMs;
  while (true) {
    if (opts.signal?.aborted) throw new Error("Codex OAuth refresh aborted");
    let acquired = false;
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        if (isAbandonedLock(lockDir, ownerPath, opts)) {
          const reclaimed = reclaimAbandonedLock(lockDir, ownerPath, opts);
          if (reclaimed && Date.now() < deadline) continue;
        }
        if (Date.now() < deadline) {
          await abortableSleep(15, opts.signal);
          continue;
        }
        throw new Error("Codex OAuth refresh lock timed out");
      }
      throw new Error(`Codex OAuth refresh lock failed (${code ?? "error"})`);
    }
    if (acquired) {
      const myToken = randomBytes(12).toString("hex");
      try {
        chmodSync(lockDir, 0o700);
        const record: LockOwnerRecord = {
          pid: process.pid,
          host: hostname(),
          token: myToken,
          createdAtMs: Date.now(),
        };
        writeFileSync(ownerPath, JSON.stringify(record), { mode: 0o600, flag: "wx" });
        return await fn();
      } finally {
        try {
          const current = readLockOwner(ownerPath);
          if (!current || current.token === myToken) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}

function persistRefreshedAtomically(
  path: string,
  updated: Record<string, unknown>,
  expected: { accessToken: string; refreshToken?: string },
): void {
  const staging = `${path}.wrathplus-stage-${randomBytes(8).toString("hex")}`;
  try {
    mkdirSync(staging, { mode: 0o700 });
    chmodSync(staging, 0o700);
    const tmp = join(staging, "auth.json");
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, JSON.stringify(updated, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Re-verify the target file was not concurrently modified or replaced before swapping.
    const current = readAuthFile(path);
    if (
      current.creds.accessToken !== expected.accessToken ||
      current.creds.refreshToken !== expected.refreshToken
    ) {
      throw new Error("Codex auth file changed concurrently during refresh");
    }
    renameSync(tmp, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Load Codex CLI OAuth credentials from `~/.codex/auth.json`, refreshing atomically if stale. */
export async function loadCodexCredentials(opts: CodexAuthOptions = {}): Promise<CodexCredentials> {
  const path = resolveCodexAuthPath(opts);
  const nowSec = opts.now ? opts.now() : Math.floor(Date.now() / 1000);
  const initial = readAuthFile(path);

  if (!opts.forceRefresh && isFresh(initial.creds, nowSec)) {
    return initial.creds;
  }

  return withDirLock(
    path,
    {
      timeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      ownerGraceMs: opts.ownerGraceMs ?? DEFAULT_OWNER_GRACE_MS,
      staleLockMs: opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
      isPidAlive: opts.isPidAlive ?? defaultIsPidAlive,
      signal: opts.signal,
    },
    async () => {
      const locked = readAuthFile(path);
      const lockedNow = opts.now ? opts.now() : Math.floor(Date.now() / 1000);

      // If another process already refreshed while we waited for the lock, reuse it.
      if (isFresh(locked.creds, lockedNow)) {
        if (!opts.forceRefresh) return locked.creds;
        if (opts.staleAccessToken && locked.creds.accessToken !== opts.staleAccessToken) {
          return locked.creds;
        }
      }

      if (!locked.creds.refreshToken) {
        if (
          !opts.forceRefresh &&
          (locked.creds.expiresAtSec === undefined || locked.creds.expiresAtSec > lockedNow)
        ) {
          return locked.creds;
        }
        throw new Error(
          "Codex OAuth token expired and no refresh_token is available (run `codex login`)",
        );
      }

      const fetchFn = opts.fetch ?? fetch;
      const tokenUrl = opts.tokenUrl ?? CODEX_OAUTH_TOKEN_URL;
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: CODEX_OAUTH_CLIENT_ID,
        refresh_token: locked.creds.refreshToken,
      });
      const timeout = AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

      let res: Response;
      try {
        res = await fetchFn(tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal,
        });
      } catch {
        throw new Error("Codex OAuth token refresh network error");
      }
      if (!res.ok) {
        throw new Error(`Codex OAuth token refresh failed (HTTP ${res.status})`);
      }

      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        throw new Error("Codex OAuth token refresh returned invalid JSON");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("Codex OAuth token refresh returned unexpected payload");
      }
      const p = payload as Record<string, unknown>;
      const newAccess = nonEmptyString(p.access_token);
      if (!newAccess) {
        throw new Error("Codex OAuth token refresh response missing access_token");
      }
      const newRefresh = nonEmptyString(p.refresh_token) ?? locked.creds.refreshToken;
      const newIdToken = nonEmptyString(p.id_token) ?? nonEmptyString(locked.tokens.id_token);
      const newAccountId = extractAccountIdFromJwt(newAccess) ?? locked.creds.accountId;

      const updatedTokens: Record<string, unknown> = {
        ...locked.tokens,
        access_token: newAccess,
        refresh_token: newRefresh,
        ...(newIdToken ? { id_token: newIdToken } : {}),
        ...(newAccountId ? { account_id: newAccountId } : {}),
      };
      const updatedRaw: Record<string, unknown> = {
        ...locked.raw,
        tokens: updatedTokens,
        last_refresh: new Date(lockedNow * 1000).toISOString(),
      };

      persistRefreshedAtomically(path, updatedRaw, {
        accessToken: locked.creds.accessToken,
        refreshToken: locked.creds.refreshToken,
      });

      return {
        accessToken: newAccess,
        refreshToken: newRefresh,
        accountId: newAccountId,
        expiresAtSec: extractExpFromJwt(newAccess) ?? lockedNow + FALLBACK_TTL_SECONDS,
        authPath: path,
      };
    },
  );
}
