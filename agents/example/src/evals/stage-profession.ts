// Guid-safe local character stager for profession evals (`kharanos-smithing@1`).
// Uses AzerothCore's offline DB updates for position/level/skills/spells + SOAP `.additem`
// (via the live worldserver) for item creation so every item GUID comes from the server's
// own HighGuid::Item generator. Never touches non-eval accounts and never prints credentials.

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

export interface StageProfessionOptions {
  readonly evalId: string;
  readonly account: string;
  readonly character: string;
  readonly wrathbenchDir: string;
  readonly dbContainer?: string;
  readonly soapUrl?: string;
  readonly moduleUrl?: string;
  readonly log?: (line: string) => void;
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

/** Build the deterministic offline SQL statements that set level 6, Kharanos spawn, 10s,
 *  level-6 Paladin spells, and strip any pre-existing professions/corpses/quests. */
export function buildKharanosOfflineSql(characterName: string): string {
  const safeName = characterName.replace(/'/g, "");
  const start = KHARANOS_SMITHING.start;
  const profIds = [...new Set(Object.values(PROFESSION_SKILL_IDS))].join(",");
  // Paladin trainer spells up to level 6 in 3.3.5a:
  // 635 Holy Light R1, 465 Devotion Aura R1, 19740 Blessing of Might R1, 21084 Seal of Righteousness,
  // 20271 Judgement of Light, 498 Divine Protection, 639 Holy Light R2 (lvl 6)
  const paladinSpells = [635, 465, 19740, 21084, 20271, 498, 639];
  const spellInserts = paladinSpells
    .map((id) => `INSERT IGNORE INTO character_spell (guid, spell, specMask) VALUES (@g, ${id}, 1);`)
    .join(" ");

  return [
    "USE acore_characters;",
    `SET @g = (SELECT guid FROM characters WHERE name = '${safeName}' LIMIT 1);`,
    `DELETE FROM corpse WHERE guid = @g;`,
    `DELETE FROM character_aura WHERE guid = @g;`,
    `DELETE FROM character_queststatus WHERE guid = @g;`,
    `DELETE FROM character_queststatus_rewarded WHERE guid = @g;`,
    `DELETE FROM character_skills WHERE guid = @g AND skill IN (${profIds});`,
    // Remove all worn/bag items except Hearthstone (6948) so starter gear + bags are clean.
    `DELETE ci, ii FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry != 6948;`,
    `UPDATE characters SET level = 6, xp = 0, money = ${KHARANOS_SMITHING_START_COPPER}, map = ${start.map}, zone = ${start.zoneId}, position_x = ${start.x}, position_y = ${start.y}, position_z = ${start.z}, orientation = 0.0, playerFlags = (playerFlags & ~16), health = 250, power1 = 220 WHERE guid = @g;`,
    // Ensure Paladin weapon/armor skills (1H Maces=54, Defense=95, Mail=413, Shields=433) are capped for lvl 6 (30/30).
    `UPDATE character_skills SET value = 30, max = 30 WHERE guid = @g AND skill IN (54, 95, 413, 433);`,
    spellInserts,
    `SELECT @g AS guid;`,
  ].join(" ");
}

/** Build the SQL to move newly SOAP-added starter gear & pouches from bag slots into equipment/bag slots. */
export function buildKharanosEquipSql(characterName: string): string {
  const safeName = characterName.replace(/'/g, "");
  const moveOne = (itemId: number, targetSlot: number): string =>
    `UPDATE character_inventory SET bag = 0, slot = ${targetSlot} WHERE guid = @g AND item = (SELECT item FROM (SELECT ci.item FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry = ${itemId} AND ci.slot >= 23 ORDER BY ci.slot LIMIT 1) t);`;

  const lines: string[] = [
    "USE acore_characters;",
    `SET @g = (SELECT guid FROM characters WHERE name = '${safeName}' LIMIT 1);`,
  ];
  for (const gear of KHARANOS_SMITHING_STARTER_GEAR) {
    lines.push(moveOne(gear.itemId, gear.equipSlot));
  }
  KHARANOS_SMITHING_STARTER_BAGS.forEach((bagItemId, idx) => {
    lines.push(moveOne(bagItemId, 19 + idx));
  });
  return lines.join(" ");
}

async function execMysql(dbContainer: string, dbPassword: string, sql: string): Promise<string> {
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
  dbContainer: string,
  dbPassword: string,
  character: string,
  timeoutMs = 35_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = await execMysql(
      dbContainer,
      dbPassword,
      `SELECT online FROM acore_characters.characters WHERE name='${character}' LIMIT 1;`,
    );
    if (out.trim() === "0") return;
    await Bun.sleep(500);
  }
  throw new Error(`timed out waiting for "${character}" to finish logging out (online=0)`);
}

async function soapCommand(soapUrl: string, soapUser: string, soapPass: string, command: string): Promise<string> {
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
  if (!res.ok) {
    throw new Error(`SOAP command "${command}" failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return text;
}

/** Stage an existing logged-out Dwarf Paladin on the local WrathBench AzerothCore stack for `kharanos-smithing@1`. */
export async function stageProfessionEval(opts: StageProfessionOptions): Promise<{ character: string; account: string }> {
  if (opts.evalId !== KHARANOS_SMITHING_EVAL_ID) {
    throw new Error(`eval stage currently supports "${KHARANOS_SMITHING_EVAL_ID}", got "${opts.evalId}"`);
  }
  const { account, character } = validateStageTarget(opts.account, opts.character);
  const log = opts.log ?? ((line) => console.log(line));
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

  if (!dbPass) throw new Error("WRATHBENCH_DB_ROOT_PASSWORD is unset (check WrathBench/.env)");

  // 1) Verify character exists, belongs to the target account, is offline, and is a Dwarf Paladin.
  const row = await execMysql(
    dbContainer,
    dbPass,
    `SELECT c.guid, c.race, c.class, c.online, UPPER(a.username) FROM acore_characters.characters c JOIN acore_auth.account a ON a.id = c.account WHERE c.name='${character}' LIMIT 1;`,
  );
  if (!row) {
    throw new Error(
      `character "${character}" does not exist yet — create a level-1 Dwarf Paladin named "${character}" on account ${account} first, then re-run stage`,
    );
  }
  const [, raceStr, classStr, onlineStr, ownerAccount] = row.split(/\s+/);
  if (ownerAccount && ownerAccount.toUpperCase() !== account) {
    throw new Error(`character "${character}" belongs to account ${ownerAccount}, not ${account}`);
  }
  if (Number(onlineStr) !== 0) {
    throw new Error(`character "${character}" is currently online; log out before staging`);
  }
  if (Number(raceStr) !== KHARANOS_SMITHING.start.race || Number(classStr) !== KHARANOS_SMITHING.start.class) {
    throw new Error(
      `character "${character}" has race=${raceStr} class=${classStr}, expected Dwarf Paladin (race=3 class=2)`,
    );
  }

  log(`[stage] resetting ${character} (${account}) offline -> Lv6 Dwarf Paladin in Kharanos with 10s & clean professions`);
  await execMysql(dbContainer, dbPass, buildKharanosOfflineSql(character));

  // 2) If mod-agent & SOAP are reachable, briefly log in via mod-agent to run guid-safe `.additem`,
  //    then log out and move the starter gear + pouches into equipment/bag slots.
  if (modSecret && existsSync(join(wbDir, "wrath-mcp", "sdk", "src", "index.ts"))) {
    if (!soapPass) {
      throw new Error("WRATHBENCH_STAGER_PASSWORD (or WRATHBENCH_SOAP_PASSWORD) is unset (check WrathBench/.env)");
    }
    const sdkUrl = new URL(`file://${join(wbDir, "wrath-mcp", "sdk", "src", "index.ts")}`).href;
    const sdk = (await import(sdkUrl)) as {
      connect: (o: { baseUrl: string; token: string; secret: string; account: string }) => Promise<{
        createSession: (r: { character: string }) => Promise<unknown>;
        logout: () => Promise<unknown>;
        close: () => void;
      }>;
    };
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account });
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
      await Bun.sleep(500);
    } finally {
      await client.logout().catch(() => {});
      client.close();
    }
    // Outside an inn, AzerothCore's logout countdown takes 20s+; if still online after 1.5s,
    // `.kick` triggers immediate `LogoutPlayer(save=true)` so inventory saves cleanly right away.
    await Bun.sleep(1_500);
    const stillOnline = await execMysql(
      dbContainer,
      dbPass,
      `SELECT online FROM acore_characters.characters WHERE name='${character}' LIMIT 1;`,
    );
    if (stillOnline.trim() !== "0") {
      await soapCommand(soapUrl, soapUser, soapPass, `.kick ${character}`).catch(() => {});
    }
    await waitUntilOffline(dbContainer, dbPass, character);
    await execMysql(dbContainer, dbPass, buildKharanosEquipSql(character));
  } else {
    log("[stage] warning: WrathBench SDK/secret unavailable — skipped SOAP starter gear grant");
  }

  log(`[stage] ready: ${character} (${account}) staged for ${KHARANOS_SMITHING_EVAL_ID} in Kharanos`);
  return { account, character };
}
