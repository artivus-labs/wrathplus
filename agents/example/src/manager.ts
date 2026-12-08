// The agents the Manager (the launcher) knows, and their clients: the same registry and private
// files its Agents page uses (`crates/wrathplus-manager/src/agents.rs`), so an agent made there
// runs here, and one running here shows there. Accounts are made and agents removed only by the
// launcher's CLI (`wrathplus-manager agents`, below); this file never writes the registry.
//
//   <state home>/agents/agents.json          [{ name, account, port }]
//   <state home>/agents/<ACCOUNT>/password    the realm account's password (0600)
//   <state home>/agents/<ACCOUNT>/token       the control port's token (0600)
//   <state home>/agents/<ACCOUNT>/home/       the client's own settings, cache and saved variables
//   <state home>/agents/<ACCOUNT>/notes/      the example agent's memory, to-dos and session logs
//   <state home>/agents/<ACCOUNT>/client.log  the client's log
//   <state home>/agents/<ACCOUNT>/running.json  while this example agent drives it
//   <state home>/agents/<ACCOUNT>/agent.json    its harness settings (`agent-config.ts`)

import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Subprocess } from "bun";

/** The managed realm (`packaging/server/runtime.sh`), as the Manager's agents use it. */
const REALM_ADDRESS = "127.0.0.1:13724";
const REALM_NAME = "WrathPlus Local";

export interface ManagedAgent {
  name: string;
  account: string;
  port: number;
}

export interface Running {
  pid: number;
  port: number;
  model: string;
  goal: string;
  started: string;
}

/** The checkout this file is in: the main one, even from a linked worktree (state lives there). */
export function mainCheckout(from = import.meta.dir): string {
  const run = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: from });
  if (run.exitCode !== 0) throw new Error("Not inside a WrathPlus checkout (git rev-parse failed).");
  return dirname(run.stdout.toString().trim());
}

/** `wrathplus_formats::default_state_home`: `wrathplus-config` in the main checkout. */
export function stateHome(env = process.env): string {
  if (env.WRATHPLUS_STATE_HOME) return env.WRATHPLUS_STATE_HOME;
  return join(mainCheckout(), "wrathplus-config");
}

export const agentDir = (home: string, account: string) => join(home, "agents", account);

export function loadAgents(home = stateHome()): ManagedAgent[] {
  const path = join(home, "agents", "agents.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ManagedAgent[]) : [];
}

/** By name or account, case-insensitive. */
export function findAgent(agents: ManagedAgent[], key: string): ManagedAgent | undefined {
  const k = key.toLowerCase();
  return agents.find((a) => a.name.toLowerCase() === k || a.account.toLowerCase() === k);
}

function secret(dir: string, file: string): string {
  const path = join(dir, file);
  if (!existsSync(path)) throw new Error(`${path} is missing: recreate the agent in the Manager.`);
  return readFileSync(path, "utf8").trim();
}

export const tokenOf = (home: string, agent: ManagedAgent) => secret(agentDir(home, agent.account), "token");
export const urlOf = (agent: ManagedAgent) => `http://127.0.0.1:${agent.port}`;
export const viewOf = (home: string, agent: ManagedAgent) => `${urlOf(agent)}/view?token=${tokenOf(home, agent)}`;

interface ManagerConfig {
  data: string;
  locale: string;
  repo: string;
  target: string;
}

function managerConfig(home: string): ManagerConfig {
  const path = join(home, "manager.json");
  if (!existsSync(path)) throw new Error(`${path} is missing: set the Manager up first (Client page).`);
  return JSON.parse(readFileSync(path, "utf8")) as ManagerConfig;
}

/** The client binary: WRATHPLUS_CLIENT, else the Manager's discovery order (`setup::discover`). */
export function clientBinary(home: string, env = process.env): string {
  if (env.WRATHPLUS_CLIENT) return env.WRATHPLUS_CLIENT;
  const config = managerConfig(home);
  const name = process.platform === "win32" ? "wrathplus.exe" : "wrathplus";
  const found = [
    join(config.target, "manager/bin", name),
    join(config.target, name),
    join(config.target, "bin", name),
    join(config.target, "play", name),
    join(config.target, "release", name),
    join(config.repo, "target/azb-live/bin", name),
  ].find((path) => existsSync(path) && (statSync(path).mode & 0o111) !== 0);
  if (!found) throw new Error("No client build found: build it on the Manager's Client page, or set WRATHPLUS_CLIENT.");
  return found;
}

/** How the console runs `wrathplus maps export` (agents/console/server/maps.ts): the client binary
 *  (WRATHPLUS_CLIENT, else the Manager's), with the install the Manager launches it on (WOW_DATA and
 *  WOW_LOCALE from the environment, else manager.json; the Wrath data profile); or why it cannot. */
export function mapExportCommand(home: string, env = process.env): { command: string[]; env: Record<string, string> } | { error: string } {
  let binary: string;
  let config: Partial<ManagerConfig> = {};
  try {
    config = managerConfig(home);
  } catch {
    // No Manager settings: the environment has to say it all.
  }
  try {
    binary = clientBinary(home, env);
  } catch (error) {
    return { error: `No client to export with: ${(error as Error).message}` };
  }
  const data = env.WOW_DATA || config.data;
  if (!data) return { error: "No WoW install known: set WOW_DATA, or set the Manager up (Client page)." };
  return { command: [binary], env: { WOW_DATA: data, WOW_CLIENT_PROFILE: env.WOW_CLIENT_PROFILE || "wrath", WOW_LOCALE: env.WOW_LOCALE || config.locale || "enUS" } };
}

/** The realm's navmesh, for AgentMoveTo: WOW_NAV_MMAPS, else the managed server's data folder. */
export function mmaps(home: string, env = process.env): string | undefined {
  if (env.WOW_NAV_MMAPS) return env.WOW_NAV_MMAPS;
  const path = join(home, "manager-server.json");
  if (!existsSync(path)) return undefined;
  const data = (JSON.parse(readFileSync(path, "utf8")) as { data?: string }).data;
  return data && existsSync(join(data, "mmaps")) ? join(data, "mmaps") : undefined;
}

/** Is something answering on the agent's control port? */
export async function answering(agent: ManagedAgent, token: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  if (signal?.aborted) return null;
  try {
    const timeout = AbortSignal.timeout(1500);
    const response = await fetch(`${urlOf(agent)}/status`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Start the agent's headless client, as the Manager's Start does, logged in to the managed realm. */
export function startClient(home: string, agent: ManagedAgent, character?: string): Subprocess {
  const dir = agentDir(home, agent.account);
  const config = managerConfig(home);
  const nav = mmaps(home);
  // A fresh log per start, so an exit reads its own lines.
  writeFileSync(join(dir, "client.log"), "");
  const log = Bun.file(join(dir, "client.log"));
  return Bun.spawn(
    [
      clientBinary(home),
      ...["--server", REALM_ADDRESS, "--account", agent.account, "--password-env", "WRATHPLUS_AGENT_PASSWORD"],
      ...["--realm", REALM_NAME, "--agent-port", String(agent.port)],
      ...(character ? ["--character", character, "--enter-world"] : []),
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        WOW_DATA: config.data,
        WOW_CLIENT_PROFILE: "wrath",
        WOW_LOCALE: config.locale,
        WRATHPLUS_HOME: join(dir, "home"),
        WOW_HEADLESS: "1",
        WOW_AGENT_TOKEN: tokenOf(home, agent),
        WRATHPLUS_AGENT_PASSWORD: secret(dir, "password"),
        ...(nav ? { WOW_NAV_MMAPS: nav } : {}),
      },
      stdin: "ignore",
      stdout: log,
      stderr: log,
    },
  );
}

/** Whether a client the agent started needs restarting: it exited, or it was in the world and is
 *  back at the login screen (a disconnect). Character select is not a disconnect: logging out is a
 *  planner's choice. */
export function needsRestart(status: Record<string, unknown> | null, wasInWorld: boolean, exited: boolean): boolean {
  return exited || (wasInWorld && status?.state === "Login");
}

/** Why a client that exited at start did: its own words from the log, and what to do about them. */
export function exitReason(log: string): string {
  const lines = log.split("\n");
  const said = lines.filter((l) => l.trim() && !/^\d{4}-\d\d-\d\dT/.test(l)).slice(0, 2);
  const errors = lines.filter((l) => / ERROR /.test(l)).slice(0, 3).map((l) => l.replace(/^\S+\s+ERROR\s+/, ""));
  const reason = [...said, ...errors].join("\n  ");
  const hint = /unknown argument "--agent-port"/.test(log)
    ? "\nThis client build predates the agent port: rebuild it (Manager, Client page) or set WRATHPLUS_CLIENT."
    : "";
  return (reason ? `:\n  ${reason}` : "") + hint;
}

/** Where a client that never got past loading stopped, from its last status, and what to check. */
export function stuckReason(status: Record<string, unknown> | null): string {
  if (!status) return " Its control port never answered.";
  if (status.state === "Login") return " It is still at the login screen: is the realm running (Manager, Server: Start)?";
  return ` It stopped at ${String(status.state ?? "an unknown state")}.`;
}

/** Wait until the client is past loading: in the world, or at character select with its UI up. */
export async function waitReady(
  agent: ManagedAgent,
  token: string,
  client: Subprocess,
  logPath: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const until = Date.now() + timeoutMs;
  let last: Record<string, unknown> | null = null;
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error("Aborted before the client became ready.");
    if (client.exitCode !== null || client.signalCode !== null) {
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
      throw new Error(`The client exited (${client.signalCode ?? `code ${client.exitCode}`})${exitReason(log)}\n(log: ${logPath})`);
    }
    const status = await answering(agent, token, signal);
    if (signal?.aborted) throw new Error("Aborted before the client became ready.");
    last = status ?? last;
    const player = status?.player as { level?: number } | undefined;
    if (status?.in_world && (player?.level ?? 0) > 0) return status;
    if (status?.ui_ready && status.state === "CharSelect") return status;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, 1000);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  throw new Error(`The client did not reach the world or character select in ${timeoutMs / 1000}s.${stuckReason(last)}`);
}

export function markRunning(home: string, agent: ManagedAgent, running: Running): void {
  writeFileSync(join(agentDir(home, agent.account), "running.json"), JSON.stringify(running, null, 2));
}

export function clearRunning(home: string, agent: ManagedAgent): void {
  rmSync(join(agentDir(home, agent.account), "running.json"), { force: true });
}

/** This example agent's record for a running agent, if its process is still alive. */
export function runningOf(home: string, agent: ManagedAgent): Running | null {
  const path = join(agentDir(home, agent.account), "running.json");
  if (!existsSync(path)) return null;
  const running = JSON.parse(readFileSync(path, "utf8")) as Running;
  try {
    process.kill(running.pid, 0);
    return running;
  } catch {
    return null;
  }
}

export interface ClientLock {
  pid: number;
  token: string;
  url: string;
  owner: string;
  agentId?: string | null;
  startedAt: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
/** Minimum age before an unreadable/corrupt lock file may be treated as stale. */
const CORRUPT_LOCK_GRACE_MS = 2_000;
/** Minimum age before a stuck reclaim mutex directory may be cleared. */
const RECLAIM_DIR_STALE_MS = 5_000;

/** Normalize a client control-port URL so loopback aliases (`localhost`, `127.0.0.1`, `[::1]`)
 *  resolve to one canonical client identity (`http://127.0.0.1:<port>`). */
export function canonicalClientUrl(raw: string): string {
  const parsed = new URL(raw);
  const proto = parsed.protocol.toLowerCase();
  const host = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) ? "127.0.0.1" : parsed.hostname.toLowerCase();
  const port = parsed.port || (proto === "https:" ? "443" : "80");
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${proto}//${host}:${port}${path}`;
}

function clientLockPath(home: string, canonicalUrl: string): string {
  const key = createHash("sha256").update(canonicalUrl).digest("hex").slice(0, 16);
  return join(home, "locks", `${key}.lock`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type ReadLockResult =
  | { state: "missing" }
  | { state: "valid"; lock: ClientLock }
  | { state: "unreadable"; ageMs: number };

function readLockFile(path: string): ReadLockResult {
  try {
    const st = statSync(path);
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<ClientLock>;
    if (typeof parsed.pid === "number" && typeof parsed.token === "string" && parsed.token.length > 0) {
      return { state: "valid", lock: parsed as ClientLock };
    }
    return { state: "unreadable", ageMs: Math.max(0, Date.now() - st.mtimeMs) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { state: "missing" };
    try {
      const st = statSync(path);
      return { state: "unreadable", ageMs: Math.max(0, Date.now() - st.mtimeMs) };
    } catch {
      return { state: "missing" };
    }
  }
}

/** Active owner of a client control-port URL (ordinary harness or eval), if its PID is alive. */
export function clientLockOf(home: string, url: string): ClientLock | null {
  const path = clientLockPath(home, canonicalClientUrl(url));
  const read = readLockFile(path);
  if (read.state === "valid" && pidAlive(read.lock.pid)) return read.lock;
  return null;
}

/** Reclaim a confirmed-dead (or long-corrupt) lock file under an atomic per-lock `mkdir` mutex,
 *  verifying the exact observed token/state before unlinking so a replacement owner is never removed. */
function tryReclaimStaleLock(lockPath: string, expectedToken: string | null): boolean {
  const reclaimDir = `${lockPath}.reclaim`;
  try {
    mkdirSync(reclaimDir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      try {
        const st = statSync(reclaimDir);
        if (Date.now() - st.mtimeMs > RECLAIM_DIR_STALE_MS) {
          rmSync(reclaimDir, { recursive: true, force: true });
        }
      } catch {
        // Another process finished reclaiming.
      }
    }
    return false;
  }
  try {
    const current = readLockFile(lockPath);
    if (current.state === "missing") return true;
    if (current.state === "valid") {
      if (pidAlive(current.lock.pid)) return false;
      if (expectedToken !== null && current.lock.token !== expectedToken) return false;
      rmSync(lockPath, { force: true });
      return true;
    }
    if (current.ageMs >= CORRUPT_LOCK_GRACE_MS) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    try {
      rmdirSync(reclaimDir);
    } catch {
      // Ignore if already removed.
    }
  }
}

/** Acquire exclusive ownership for a client control-port URL across ordinary and eval harnesses,
 *  using atomic `linkSync` from a fully written temp file + token-verified release so multiprocess
 *  contention can never publish a partial lock or delete a replacement owner's lock. */
export function acquireClientLock(
  home: string,
  url: string,
  info: { owner: string; agentId?: string | null },
): () => void {
  const canonical = canonicalClientUrl(url);
  const path = clientLockPath(home, canonical);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const myToken = randomBytes(12).toString("hex");
  const payload: ClientLock = {
    pid: process.pid,
    token: myToken,
    url: canonical,
    owner: info.owner,
    ...(info.agentId ? { agentId: info.agentId } : {}),
    startedAt: new Date().toISOString(),
  };
  const tmpPath = `${path}.${process.pid}.${myToken}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });

  let acquired = false;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        linkSync(tmpPath, path);
        acquired = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        const current = readLockFile(path);
        if (current.state === "missing") continue;
        if (current.state === "valid") {
          if (pidAlive(current.lock.pid)) {
            throw new Error(`client ${canonical} is already owned by ${current.lock.owner} (pid ${current.lock.pid})`);
          }
          if (tryReclaimStaleLock(path, current.lock.token)) continue;
          throw new Error(`client ${canonical} is already owned (stale lock reclamation in progress)`);
        }
        // Unreadable/partially initialized lock is NEVER treated as immediately stale.
        if (current.ageMs >= CORRUPT_LOCK_GRACE_MS && tryReclaimStaleLock(path, null)) continue;
        throw new Error(`client ${canonical} is already owned (lock busy)`);
      }
    }
  } finally {
    rmSync(tmpPath, { force: true });
  }

  if (!acquired) {
    throw new Error(`client ${canonical} is already owned`);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = readLockFile(path);
    if (current.state === "valid" && current.lock.token === myToken) {
      rmSync(path, { force: true });
    }
  };
}

/** The launcher's binary, which owns accounts and the registry (`wrathplus-manager agents`):
 *  WRATHPLUS_MANAGER, else a release or debug build in the Manager's target folder or the main
 *  checkout's. */
export function managerBinary(home: string, env = process.env): string {
  if (env.WRATHPLUS_MANAGER) return env.WRATHPLUS_MANAGER;
  const name = process.platform === "win32" ? "wrathplus-manager.exe" : "wrathplus-manager";
  const targets = [join(dirname(home), "target")];
  try {
    targets.unshift(managerConfig(home).target);
  } catch {
    // No Manager settings yet: the checkout's own target folder.
  }
  const found = targets
    .flatMap((t) => [join(t, "release", name), join(t, "debug", name)])
    .find((path) => existsSync(path) && (statSync(path).mode & 0o111) !== 0);
  if (!found) throw new Error("No launcher build found: cargo build --release -p wrathplus-manager, or set WRATHPLUS_MANAGER.");
  return found;
}

/** `--repo` for the CLI: the checkout whose `wrathplus-config` is this state home. */
function repoOf(home: string): string {
  if (basename(home) !== "wrathplus-config") {
    throw new Error(`The launcher keeps its state in <checkout>/wrathplus-config; ${home} is not one (WRATHPLUS_STATE_HOME).`);
  }
  return dirname(home);
}

/** One `wrathplus-manager agents ...` run: its JSON, or its error as an Error. `command` replaces
 *  the binary (tests). Passwords and tokens never pass through here: the CLI writes them. */
export async function managerAgents(home: string, args: string[], command?: string[]): Promise<Record<string, unknown>> {
  const run = Bun.spawn([...(command ?? [managerBinary(home)]), "agents", ...args, "--repo", repoOf(home)], {
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(out) as Record<string, unknown>;
  } catch {
    throw new Error(`wrathplus-manager agents ${args[0]} failed (exit ${code}): ${(err || out).trim().slice(0, 300)}`);
  }
  if (code !== 0 || typeof body.error === "string") throw new Error(String(body.error ?? `exit ${code}`));
  return body;
}

/** Make the realm account, its private files and the registry entry, through the launcher. */
export async function addAgent(home: string, name: string, port?: number, command?: string[]): Promise<ManagedAgent> {
  const body = await managerAgents(home, ["add", name, ...(port ? ["--port", String(port)] : [])], command);
  const made = body.agent as ManagedAgent;
  return { name: made.name, account: made.account, port: made.port };
}

/** Forget an agent in the launcher; with `deleteFiles`, its private folder goes too. */
export async function removeAgent(home: string, account: string, deleteFiles: boolean, command?: string[]): Promise<void> {
  await managerAgents(home, ["remove", account, ...(deleteFiles ? ["--delete-files"] : [])], command);
}
