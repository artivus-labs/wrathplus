// Guid-safe local character stager for profession evals (`kharanos-smithing@1`).
// Preflights all dependencies (DB target, SOAP auth, WrathBench SDK/mod-agent) before any
// mutation, binds every SQL write phase to the verified offline character GUID/account inside
// a locked transaction, resets the spellbook deterministically, grants starter gear & bags via
// SOAP `.additem`, and verifies every final equipment & bag slot before reporting ready.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  KHARANOS_SMITHING,
  KHARANOS_SMITHING_EVAL_ID,
  KHARANOS_SMITHING_START_COPPER,
  KHARANOS_SMITHING_STARTER_BAGS,
  KHARANOS_SMITHING_STARTER_GEAR,
  PROFESSION_SKILL_IDS,
} from "../../../console/server/evals-profession.ts";

/** Account allowlist so staging can never mutate non-benchmark player accounts. */
export const STAGE_ACCOUNT_RE = /^(EVAL\d+|SMOKE\d*|PROBE\d*|SMITH\d*|PARTY\d+)$/i;

/** Valid WoW 3.3.5a character name (2..12 ASCII letters). */
export const CHARACTER_NAME_RE = /^[A-Za-z]{2,12}$/;

/** Deterministic level-6 Dwarf Paladin trainer spells in 3.3.5a (racial passives, languages,
 *  and weapon/armor proficiencies are granted automatically via `character_skills` / DBC):
 *  465 Devotion Aura R1, 498 Divine Protection, 635 Holy Light R1, 639 Holy Light R2,
 *  19740 Blessing of Might R1, 20271 Judgement of Light, 21084 Seal of Righteousness. */
export const KHARANOS_PALADIN_SPELLS = [465, 498, 635, 639, 19740, 20271, 21084] as const;

export interface StageTargetRow {
  readonly guid: number;
  readonly accountId: number;
  readonly characterName: string;
}

export interface StageSdkClient {
  createSession: (req: { character: string }) => Promise<unknown>;
  logout: () => Promise<unknown>;
  close: () => void;
}

export interface StageSdkModule {
  connect: (opts: { baseUrl: string; token: string; secret: string; account: string }) => Promise<StageSdkClient>;
}

export interface StageProfessionDeps {
  execMysql?: (dbContainer: string, dbPassword: string, sql: string) => Promise<string>;
  soapCommand?: (soapUrl: string, soapUser: string, soapPass: string, command: string) => Promise<string>;
  loadSdk?: (sdkPath: string) => Promise<StageSdkModule>;
  existsSync?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface StageProfessionOptions {
  readonly evalId: string;
  readonly account: string;
  readonly character: string;
  readonly wrathbenchDir: string;
  readonly dbContainer?: string;
  readonly soapUrl?: string;
  readonly moduleUrl?: string;
  readonly log?: (line: string) => void;
  /** Optional dependency overrides for hermetic unit tests. */
  readonly deps?: StageProfessionDeps;
}

export function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[key] = val;
  }
  return out;
}

export function validateStageTarget(account: string, character: string): { account: string; character: string } {
  const acc = account.trim().toUpperCase();
  const rawChar = character.trim();
  if (!STAGE_ACCOUNT_RE.test(acc)) {
    throw new Error(
      `refusing to stage account "${account}": allowed patterns are EVAL*, SMOKE*, PROBE*, SMITH*, PARTY*`,
    );
  }
  if (!CHARACTER_NAME_RE.test(rawChar)) {
    throw new Error(`invalid character name "${character}" (must be 2-12 ASCII letters)`);
  }
  const normalizedChar = rawChar[0]!.toUpperCase() + rawChar.slice(1).toLowerCase();
  return { account: acc, character: normalizedChar };
}

function assertValidTargetRow(target: StageTargetRow): { guid: number; accountId: number; safeName: string } {
  if (!Number.isInteger(target.guid) || target.guid <= 0) {
    throw new Error(`invalid character guid "${target.guid}"`);
  }
  if (!Number.isInteger(target.accountId) || target.accountId <= 0) {
    throw new Error(`invalid account id "${target.accountId}"`);
  }
  if (!CHARACTER_NAME_RE.test(target.characterName)) {
    throw new Error(`invalid character name "${target.characterName}"`);
  }
  return { guid: target.guid, accountId: target.accountId, safeName: target.characterName };
}

/** Shared transactional lock + guard: locks the exact verified offline character row by
 *  `(guid, account, name, race, class, online=0) FOR UPDATE` and aborts/rolls back before any
 *  mutation if the row disappeared, changed owner/name, or came online. */
function buildTargetLockPreamble(target: StageTargetRow): string[] {
  const { guid, accountId, safeName } = assertValidTargetRow(target);
  const start = KHARANOS_SMITHING.start;
  return [
    "USE acore_characters;",
    "START TRANSACTION;",
    `SET @g = (SELECT guid FROM characters WHERE guid = ${guid} AND account = ${accountId} AND name = '${safeName}' AND race = ${start.race} AND class = ${start.class} AND online = 0 FOR UPDATE);`,
    // Fails with MySQL ERROR 3141 before any DELETE/UPDATE/INSERT if @g is NULL, rolling back the transaction.
    `SELECT JSON_EXTRACT(IF(@g IS NULL, 'STAGE_TARGET_MISMATCH', '{}'), '$') AS target_guard;`,
  ];
}

/** Build the transactional offline SQL bound to the verified character GUID/account that sets
 *  level 6, Kharanos spawn, 10s, wipes & restores the deterministic Lv6 Paladin spellbook,
 *  and strips any pre-existing professions, talents, corpses, quests, and non-hearthstone items. */
export function buildKharanosOfflineSql(target: StageTargetRow): string {
  const start = KHARANOS_SMITHING.start;
  const profIds = [...new Set(Object.values(PROFESSION_SKILL_IDS))].join(",");
  const spellInserts = KHARANOS_PALADIN_SPELLS.map(
    (id) => `INSERT INTO character_spell (guid, spell, specMask) VALUES (@g, ${id}, 1);`,
  ).join(" ");

  return [
    ...buildTargetLockPreamble(target),
    `DELETE FROM corpse WHERE guid = @g;`,
    `DELETE FROM character_aura WHERE guid = @g;`,
    `DELETE FROM character_queststatus WHERE guid = @g;`,
    `DELETE FROM character_queststatus_rewarded WHERE guid = @g;`,
    `DELETE FROM character_spell_cooldown WHERE guid = @g;`,
    `DELETE FROM character_talent WHERE guid = @g;`,
    `DELETE FROM character_spell WHERE guid = @g;`,
    `DELETE FROM character_skills WHERE guid = @g AND skill IN (${profIds});`,
    // Remove all worn/bag items except Hearthstone (6948) so starter gear + bags are clean.
    `DELETE ci, ii FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry != 6948;`,
    `UPDATE characters SET level = 6, xp = 0, money = ${KHARANOS_SMITHING_START_COPPER}, map = ${start.map}, zone = ${start.zoneId}, position_x = ${start.x}, position_y = ${start.y}, position_z = ${start.z}, orientation = 0.0, playerFlags = (playerFlags & ~16), health = 250, power1 = 220 WHERE guid = @g;`,
    // Ensure Paladin weapon/armor skills (1H Maces=54, Defense=95, Mail=413, Shields=433) are capped for lvl 6 (30/30).
    `UPDATE character_skills SET value = 30, max = 30 WHERE guid = @g AND skill IN (54, 95, 413, 433);`,
    spellInserts,
    "COMMIT;",
    `SELECT @g AS guid;`,
  ].join(" ");
}

/** Build the transactional SQL bound to the verified GUID/account that moves newly SOAP-added
 *  starter gear & pouches from backpack slots into their exact equipment & bag slots. */
export function buildKharanosEquipSql(target: StageTargetRow): string {
  const moveOne = (itemId: number, targetSlot: number): string =>
    `UPDATE character_inventory SET bag = 0, slot = ${targetSlot} WHERE guid = @g AND item = (SELECT item FROM (SELECT ci.item FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry = ${itemId} AND ci.bag = 0 AND ci.slot >= 23 ORDER BY ci.slot LIMIT 1) t);`;

  const lines: string[] = [...buildTargetLockPreamble(target)];
  for (const gear of KHARANOS_SMITHING_STARTER_GEAR) {
    lines.push(moveOne(gear.itemId, gear.equipSlot));
  }
  KHARANOS_SMITHING_STARTER_BAGS.forEach((bagItemId, idx) => {
    lines.push(moveOne(bagItemId, 19 + idx));
  });
  lines.push("COMMIT;");
  return lines.join(" ");
}

/** Verify the final inventory rows (`bag\tslot\titemEntry` per line) contain the exact 8 starter
 *  equipment pieces, both Small Brown Pouches in bag slots 19–20, and no unexpected items. */
export function verifyStagedInventoryRows(rawRows: string): void {
  const rows: { bag: number; slot: number; itemEntry: number }[] = [];
  for (const line of rawRows.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const bag = Number(parts[0]);
    const slot = Number(parts[1]);
    const itemEntry = Number(parts[2]);
    if (Number.isInteger(bag) && Number.isInteger(slot) && Number.isInteger(itemEntry)) {
      rows.push({ bag, slot, itemEntry });
    }
  }

  const problems: string[] = [];
  const expectedRootSlots = new Map<number, { itemId: number; label: string }>();
  for (const gear of KHARANOS_SMITHING_STARTER_GEAR) {
    expectedRootSlots.set(gear.equipSlot, { itemId: gear.itemId, label: `${gear.name} (slot ${gear.equipSlot})` });
  }
  KHARANOS_SMITHING_STARTER_BAGS.forEach((bagItemId, idx) => {
    expectedRootSlots.set(19 + idx, { itemId: bagItemId, label: `Small Brown Pouch (bag slot ${19 + idx})` });
  });

  const seenRootSlots = new Map<number, number>();
  for (const row of rows) {
    if (row.bag === 0 && row.slot < 23) {
      seenRootSlots.set(row.slot, row.itemEntry);
      const exp = expectedRootSlots.get(row.slot);
      if (!exp) {
        problems.push(`unexpected equipped/bag-slot item ${row.itemEntry} in slot ${row.slot}`);
      } else if (row.itemEntry !== exp.itemId) {
        problems.push(`slot ${row.slot} has item ${row.itemEntry}, expected ${exp.label} (${exp.itemId})`);
      }
    } else if (row.itemEntry !== 6948) {
      problems.push(`unexpected non-hearthstone item ${row.itemEntry} remaining in bag ${row.bag} slot ${row.slot}`);
    }
  }

  for (const [slot, exp] of expectedRootSlots) {
    if (!seenRootSlots.has(slot)) {
      problems.push(`missing ${exp.label} (item ${exp.itemId})`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`post-stage inventory verification failed: ${problems.join("; ")}`);
  }
}

/** Verify the final `character_spell` rows match the exact deterministic Lv6 Paladin spellbook. */
export function verifyStagedSpellRows(rawRows: string): void {
  const actual = new Set<number>();
  for (const line of rawRows.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const id = Number(trimmed);
    if (Number.isInteger(id) && id > 0) actual.add(id);
  }
  const expected = new Set<number>(KHARANOS_PALADIN_SPELLS);
  const missing = [...expected].filter((id) => !actual.has(id));
  const extra = [...actual].filter((id) => !expected.has(id));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing spells [${missing.join(", ")}]`);
    if (extra.length > 0) parts.push(`unexpected spells [${extra.join(", ")}]`);
    throw new Error(`post-stage spellbook verification failed: ${parts.join("; ")}`);
  }
}

async function defaultExecMysql(dbContainer: string, dbPassword: string, sql: string): Promise<string> {
  const proc = Bun.spawn(["docker", "exec", "-e", `MYSQL_PWD=${dbPassword}`, dbContainer, "mysql", "-uroot", "-N", "-e", sql], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`mysql failed (exit ${code}): ${stderr.trim().slice(0, 300)}`);
  }
  return stdout.trim();
}

async function waitUntilOffline(
  execMysql: (dbContainer: string, dbPassword: string, sql: string) => Promise<string>,
  sleep: (ms: number) => Promise<void>,
  dbContainer: string,
  dbPassword: string,
  guid: number,
  timeoutMs = 35_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = await execMysql(
      dbContainer,
      dbPassword,
      `SELECT online FROM acore_characters.characters WHERE guid = ${guid} LIMIT 1;`,
    );
    if (out.trim() === "0") return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for character guid=${guid} to finish logging out (online=0)`);
}

export async function defaultSoapCommand(
  soapUrl: string,
  soapUser: string,
  soapPass: string,
  command: string,
): Promise<string> {
  const escaped = command.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="urn:AC">
  <SOAP-ENV:Body><ns1:executeCommand><command>${escaped}</command></ns1:executeCommand></SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
  const auth = Buffer.from(`${soapUser}:${soapPass}`).toString("base64");
  const res = await fetch(soapUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "text/xml; charset=utf-8",
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok || /<faultstring>|<SOAP-ENV:Fault>/i.test(text)) {
    throw new Error(`SOAP command "${command}" failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return text;
}

async function defaultLoadSdk(sdkPath: string): Promise<StageSdkModule> {
  const sdkUrl = new URL(`file://${sdkPath}`).href;
  return (await import(sdkUrl)) as StageSdkModule;
}

/** Stage an existing logged-out Dwarf Paladin on the local WrathBench AzerothCore stack for `kharanos-smithing@1`. */
export async function stageProfessionEval(
  opts: StageProfessionOptions,
): Promise<{ character: string; account: string; guid: number }> {
  if (opts.evalId !== KHARANOS_SMITHING_EVAL_ID) {
    throw new Error(`eval stage currently supports "${KHARANOS_SMITHING_EVAL_ID}", got "${opts.evalId}"`);
  }
  const { account, character } = validateStageTarget(opts.account, opts.character);
  const log = opts.log ?? ((line) => console.log(line));
  const execMysql = opts.deps?.execMysql ?? defaultExecMysql;
  const soapCommand = opts.deps?.soapCommand ?? defaultSoapCommand;
  const loadSdk = opts.deps?.loadSdk ?? defaultLoadSdk;
  const checkExists = opts.deps?.existsSync ?? existsSync;
  const sleep = opts.deps?.sleep ?? ((ms: number) => Bun.sleep(ms));

  const wbDir = resolve(opts.wrathbenchDir);
  const env = parseEnvFile(join(wbDir, ".env"));
  const dbPass = process.env.WRATHBENCH_DB_ROOT_PASSWORD ?? env.WRATHBENCH_DB_ROOT_PASSWORD;
  const modSecret = process.env.WRATHBENCH_MODULE_SECRET ?? env.WRATHBENCH_MODULE_SECRET;
  const soapUser = process.env.WRATHBENCH_SOAP_USER ?? env.WRATHBENCH_SOAP_USER ?? "STAGER";
  const soapPass =
    process.env.WRATHBENCH_STAGER_PASSWORD ??
    env.WRATHBENCH_STAGER_PASSWORD ??
    process.env.WRATHBENCH_SOAP_PASSWORD ??
    env.WRATHBENCH_SOAP_PASSWORD ??
    "";
  const dbContainer = opts.dbContainer ?? "wrathbench-db-1";
  const soapUrl = opts.soapUrl ?? process.env.WRATHBENCH_SOAP_URL ?? "http://127.0.0.1:7878/";
  const moduleUrl = opts.moduleUrl ?? process.env.WRATHBENCH_MODULE_URL ?? "http://127.0.0.1:8086";
  const sdkPath = join(wbDir, "wrath-mcp", "sdk", "src", "index.ts");

  // ── Phase 0: Preflight ALL required dependencies before touching any DB row ──
  if (!dbPass) throw new Error("WRATHBENCH_DB_ROOT_PASSWORD is unset (check WrathBench/.env)");
  if (!modSecret) throw new Error("WRATHBENCH_MODULE_SECRET is unset (required for guid-safe starter kit staging)");
  if (!soapPass) {
    throw new Error("WRATHBENCH_STAGER_PASSWORD (or WRATHBENCH_SOAP_PASSWORD) is unset (check WrathBench/.env)");
  }
  if (!opts.deps?.loadSdk && !checkExists(sdkPath)) {
    throw new Error(`WrathBench SDK not found at ${sdkPath} (pass --wrathbench-dir <path>)`);
  }

  // Verify character exists, belongs to the target account, is offline, and is a Dwarf Paladin.
  const row = await execMysql(
    dbContainer,
    dbPass,
    `SELECT c.guid, c.account, c.race, c.class, c.online, UPPER(a.username) FROM acore_characters.characters c JOIN acore_auth.account a ON a.id = c.account WHERE c.name='${character}' LIMIT 1;`,
  );
  if (!row) {
    throw new Error(
      `character "${character}" does not exist yet — create a level-1 Dwarf Paladin named "${character}" on account ${account} first, then re-run stage`,
    );
  }
  const [guidStr, accountIdStr, raceStr, classStr, onlineStr, ownerAccount] = row.split(/\s+/);
  const guid = Number(guidStr);
  const accountId = Number(accountIdStr);
  if (!Number.isInteger(guid) || guid <= 0 || !Number.isInteger(accountId) || accountId <= 0) {
    throw new Error(`unexpected DB target row for "${character}": "${row}"`);
  }
  if (!ownerAccount || ownerAccount.toUpperCase() !== account) {
    throw new Error(`character "${character}" belongs to account ${ownerAccount ?? "unknown"}, not ${account}`);
  }
  if (Number(onlineStr) !== 0) {
    throw new Error(`character "${character}" is currently online; log out before staging`);
  }
  if (Number(raceStr) !== KHARANOS_SMITHING.start.race || Number(classStr) !== KHARANOS_SMITHING.start.class) {
    throw new Error(
      `character "${character}" has race=${raceStr} class=${classStr}, expected Dwarf Paladin (race=3 class=2)`,
    );
  }

  // Preflight SOAP connectivity/auth and WrathBench mod-agent connection BEFORE any destructive SQL!
  await soapCommand(soapUrl, soapUser, soapPass, ".server info");
  const sdk = await loadSdk(sdkPath);
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account });

  const target: StageTargetRow = { guid, accountId, characterName: character };

  try {
    // ── Phase 1: Transactional offline reset bound to verified GUID/account ──
    log(
      `[stage] resetting ${character} (guid=${guid}, ${account}) offline -> Lv6 Dwarf Paladin in Kharanos with 10s & clean spellbook/professions`,
    );
    await execMysql(dbContainer, dbPass, buildKharanosOfflineSql(target));

    // ── Phase 2: Guid-safe starter gear + pouch grant via live worldserver SOAP ──
    try {
      await client.createSession({ character });
      log(`[stage] granting ${KHARANOS_SMITHING_STARTER_GEAR.length} starter gear items + 2 pouches via SOAP`);
      for (const g of KHARANOS_SMITHING_STARTER_GEAR) {
        await soapCommand(soapUrl, soapUser, soapPass, `.additem ${character} ${g.itemId} 1`);
      }
      for (const bagId of KHARANOS_SMITHING_STARTER_BAGS) {
        await soapCommand(soapUrl, soapUser, soapPass, `.additem ${character} ${bagId} 1`);
      }
      // Give the world thread a brief tick to deliver all .additem rows before logging out.
      await sleep(500);
    } finally {
      await client.logout().catch(() => {});
    }
  } finally {
    client.close();
  }

  // Outside an inn, AzerothCore's logout countdown takes 20s+; if still online after 1.5s,
  // `.kick` triggers immediate `LogoutPlayer(save=true)` so inventory saves cleanly right away.
  await sleep(1_500);
  const stillOnline = await execMysql(
    dbContainer,
    dbPass,
    `SELECT online FROM acore_characters.characters WHERE guid = ${guid} LIMIT 1;`,
  );
  if (stillOnline.trim() !== "0") {
    await soapCommand(soapUrl, soapUser, soapPass, `.kick ${character}`).catch(() => {});
  }
  await waitUntilOffline(execMysql, sleep, dbContainer, dbPass, guid);

  // ── Phase 3: Transactional offline equip bound to verified GUID/account ──
  await execMysql(dbContainer, dbPass, buildKharanosEquipSql(target));

  // ── Phase 4: Post-stage verification of exact 8 gear slots + 2 pouches + spellbook ──
  const invRows = await execMysql(
    dbContainer,
    dbPass,
    `SELECT ci.bag, ci.slot, ii.itemEntry FROM acore_characters.character_inventory ci JOIN acore_characters.item_instance ii ON ii.guid = ci.item WHERE ci.guid = ${guid} ORDER BY ci.bag, ci.slot;`,
  );
  verifyStagedInventoryRows(invRows);

  const spellRows = await execMysql(
    dbContainer,
    dbPass,
    `SELECT spell FROM acore_characters.character_spell WHERE guid = ${guid} ORDER BY spell;`,
  );
  verifyStagedSpellRows(spellRows);

  log(`[stage] ready: ${character} (guid=${guid}, ${account}) staged for ${KHARANOS_SMITHING_EVAL_ID} in Kharanos`);
  return { account, character, guid };
}
