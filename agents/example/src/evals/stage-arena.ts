// Guid-safe local 3v3 Arena stager (`arena-3v3@1`):
// Stages two symmetric untalented level-80 3-player Alliance teams (Team Alpha on EVAL01..EVAL03
// and Team Beta on EVAL04..EVAL06 — Human Warrior, Human Mage, Dwarf Priest mirror comp with full
// class trainer spells, 0 spent talent points, Furious Gladiator PvP gear, and Medallion of the
// Alliance) pre-grouped beside Beka Zipwhistle in Stormwind.
// Preflights all dependencies (including SDK module connectivity for all 6 accounts) before any DB
// write, binds all SQL writes to verified offline GUIDs inside locked transactions, equips bags
// before PvP gear to avoid backpack overflow, verifies every final slot, and forms both 3-player
// parties through the client SDK.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARENA_3V3_EVAL_ID,
  ARENA_3V3_MEMBERS,
  ARENA_3V3_START_COPPER,
  ARENA_BATTLEMASTER,
  ARENA_PVP_LOADOUTS,
  ARENA_STARTER_BAGS,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  type ArenaMemberSpec,
} from "../../../console/server/evals-arena.ts";
import {
  CHARACTER_NAME_RE,
  defaultSoapCommand,
  parseEnvFile,
  validateStageTarget,
  type StageTargetRow,
} from "./stage-profession.ts";

export interface ArenaSdkClient {
  createSession: (req: { character: string; race?: number; class?: number }) => Promise<unknown>;
  inviteToGroup: (name: string) => Promise<unknown>;
  acceptGroupInvite: () => Promise<unknown>;
  leaveGroup: () => Promise<unknown>;
  logout: () => Promise<unknown>;
  close: () => void;
}

export interface ArenaSdkModule {
  connect: (opts: { baseUrl: string; token: string; secret: string; account: string }) => Promise<ArenaSdkClient>;
}

export interface StageArenaDeps {
  execMysql?: (dbContainer: string, dbPassword: string, sql: string) => Promise<string>;
  soapCommand?: (soapUrl: string, soapUser: string, soapPass: string, command: string) => Promise<string>;
  loadSdk?: (sdkPath: string) => Promise<ArenaSdkModule>;
  existsSync?: (path: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface StageArenaOptions {
  readonly evalId?: string;
  readonly wrathbenchDir: string;
  readonly members?: readonly ArenaMemberSpec[];
  readonly dbContainer?: string;
  readonly soapUrl?: string;
  readonly moduleUrl?: string;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly deps?: StageArenaDeps;
}

function assertArenaTarget(target: StageTargetRow): { guid: number; accountId: number; safeName: string } {
  if (!Number.isInteger(target.guid) || target.guid <= 0) throw new Error(`invalid character guid "${target.guid}"`);
  if (!Number.isInteger(target.accountId) || target.accountId <= 0) throw new Error(`invalid account id "${target.accountId}"`);
  if (!CHARACTER_NAME_RE.test(target.characterName)) throw new Error(`invalid character name "${target.characterName}"`);
  return { guid: target.guid, accountId: target.accountId, safeName: target.characterName };
}

function buildArenaLockPreamble(target: StageTargetRow, member: ArenaMemberSpec): string[] {
  const { guid, accountId, safeName } = assertArenaTarget(target);
  return [
    "USE acore_characters;",
    "START TRANSACTION;",
    `SET @g = (SELECT guid FROM characters WHERE guid = ${guid} AND account = ${accountId} AND name = '${safeName}' AND race = ${member.race} AND class = ${member.class} AND online = 0 FOR UPDATE);`,
    `SELECT JSON_EXTRACT(IF(@g IS NULL, 'STAGE_TARGET_MISMATCH', '{}'), '$') AS target_guard;`,
  ];
}

/** Transactional offline reset for one Arena combatant bound to verified `(guid, account, race, class, online=0)`. */
export function buildArenaOfflineResetSql(target: StageTargetRow, member: ArenaMemberSpec): string {
  const loadout = ARENA_PVP_LOADOUTS[member.arenaClass];
  const extraSpellInserts = loadout.extraSpells
    .map((id) => `INSERT IGNORE INTO character_spell (guid, spell, specMask) VALUES (@g, ${id}, 1);`)
    .join(" ");
  const skillInserts = loadout.skills
    .map(
      (sid) =>
        `INSERT INTO character_skills (guid, skill, value, max) VALUES (@g, ${sid}, 400, 400) ON DUPLICATE KEY UPDATE value = 400, max = 400;`,
    )
    .join(" ");

  // Keep all 6 combatants tightly grouped on the flat Stormwind Keep War Room floor in front of Beka Zipwhistle
  // (avoiding the outer pillar/wall drop-off at x <= -8407).
  const xOffset = member.team === "beta" ? 0.8 : -0.6;
  const yOffset = member.arenaClass === "mage" ? 0.6 : member.arenaClass === "priest" ? -0.6 : 0.0;

  return [
    ...buildArenaLockPreamble(target, member),
    `DELETE FROM corpse WHERE guid = @g;`,
    `DELETE FROM character_aura WHERE guid = @g;`,
    `DELETE FROM character_queststatus WHERE guid = @g;`,
    `DELETE FROM character_queststatus_rewarded WHERE guid = @g;`,
    `DELETE FROM character_spell_cooldown WHERE guid = @g;`,
    `DELETE FROM character_talent WHERE guid = @g;`,
    `DELETE FROM group_member WHERE memberGuid = @g;`,
    `DELETE FROM character_spell WHERE guid = @g;`,
    `DELETE ci, ii FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry != 6948;`,
    `UPDATE characters SET level = 80, xp = 0, money = ${ARENA_3V3_START_COPPER}, map = ${ARENA_BATTLEMASTER.map}, zone = ${ARENA_BATTLEMASTER.zoneId}, position_x = ${(ARENA_BATTLEMASTER.stageX + xOffset).toFixed(2)}, position_y = ${(ARENA_BATTLEMASTER.stageY + yOffset).toFixed(2)}, position_z = ${(ARENA_BATTLEMASTER.stageZ + 0.05).toFixed(2)}, orientation = 0.7, playerFlags = (playerFlags & ~16), health = 28000, power1 = 22000 WHERE guid = @g;`,
    `INSERT IGNORE INTO character_spell (guid, spell, specMask) SELECT @g, SpellId, 1 FROM acore_world.trainer_spell WHERE TrainerId = ${loadout.trainerId} AND ReqLevel <= 80;`,
    extraSpellInserts,
    skillInserts,
    "COMMIT;",
    `SELECT @g AS guid;`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Transactional SQL moving the 2 SOAP-granted Netherweave Bags from backpack into bag slots 19–20. */
export function buildArenaEquipBagsSql(target: StageTargetRow, member: ArenaMemberSpec): string {
  const moveBag = (bagItemId: number, slot: number): string =>
    `UPDATE character_inventory SET bag = 0, slot = ${slot} WHERE guid = @g AND item = (SELECT item FROM (SELECT ci.item FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry = ${bagItemId} AND ci.bag = 0 AND ci.slot >= 23 ORDER BY ci.slot LIMIT 1) t);`;
  const lines = [...buildArenaLockPreamble(target, member)];
  ARENA_STARTER_BAGS.forEach((bagItemId, idx) => {
    lines.push(moveBag(bagItemId, 19 + idx));
  });
  lines.push("COMMIT;");
  return lines.join(" ");
}

/** Transactional SQL moving all SOAP-granted PvP gear items (from backpack OR equipped bags) into equipment slots. */
export function buildArenaEquipGearSql(target: StageTargetRow, member: ArenaMemberSpec): string {
  const loadout = ARENA_PVP_LOADOUTS[member.arenaClass];
  const movePiece = (itemId: number, equipSlot: number): string =>
    `UPDATE character_inventory SET bag = 0, slot = ${equipSlot} WHERE guid = @g AND item = (SELECT item FROM (SELECT ci.item FROM character_inventory ci JOIN item_instance ii ON ii.guid = ci.item WHERE ci.guid = @g AND ii.itemEntry = ${itemId} AND NOT (ci.bag = 0 AND ci.slot < 23) ORDER BY ci.bag, ci.slot LIMIT 1) t);`;
  const lines = [...buildArenaLockPreamble(target, member)];
  for (const gear of loadout.gear) {
    lines.push(movePiece(gear.itemId, gear.equipSlot));
  }
  lines.push("COMMIT;");
  return lines.join(" ");
}

/** Verify final inventory rows (`bag\tslot\titemEntry`) match the member's exact PvP loadout + 2 bags + optional Hearthstone. */
export function verifyArenaInventoryRows(member: ArenaMemberSpec, rawRows: string): void {
  const loadout = ARENA_PVP_LOADOUTS[member.arenaClass];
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

  const expected = new Map<number, { itemId: number; label: string }>();
  for (const g of loadout.gear) {
    expected.set(g.equipSlot, { itemId: g.itemId, label: `${g.name} (slot ${g.equipSlot})` });
  }
  ARENA_STARTER_BAGS.forEach((bagId, idx) => {
    expected.set(19 + idx, { itemId: bagId, label: `Netherweave Bag (bag slot ${19 + idx})` });
  });

  const seen = new Map<number, number>();
  const problems: string[] = [];
  for (const row of rows) {
    if (row.bag === 0 && row.slot < 23) {
      seen.set(row.slot, row.itemEntry);
      const exp = expected.get(row.slot);
      if (!exp) {
        problems.push(`unexpected equipped/bag item ${row.itemEntry} in slot ${row.slot}`);
      } else if (row.itemEntry !== exp.itemId) {
        problems.push(`slot ${row.slot} has ${row.itemEntry}, expected ${exp.label} (${exp.itemId})`);
      }
    } else if (row.itemEntry !== 6948) {
      problems.push(`unexpected non-hearthstone item ${row.itemEntry} in bag ${row.bag} slot ${row.slot}`);
    }
  }
  for (const [slot, exp] of expected) {
    if (!seen.has(slot)) {
      problems.push(`missing ${exp.label} (item ${exp.itemId})`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`post-stage Arena inventory verification failed for ${member.character}: ${problems.join("; ")}`);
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

async function defaultLoadSdk(sdkPath: string): Promise<ArenaSdkModule> {
  const sdkUrl = new URL(`file://${sdkPath}`).href;
  return (await import(sdkUrl)) as ArenaSdkModule;
}

async function kickAndWaitOffline(
  execMysql: (dbContainer: string, dbPassword: string, sql: string) => Promise<string>,
  soapCommand: (soapUrl: string, soapUser: string, soapPass: string, command: string) => Promise<string>,
  sleep: (ms: number) => Promise<void>,
  dbContainer: string,
  dbPass: string,
  soapUrl: string,
  soapUser: string,
  soapPass: string,
  guid: number,
  character: string,
): Promise<void> {
  await sleep(1_000);
  const check = await execMysql(dbContainer, dbPass, `SELECT online FROM acore_characters.characters WHERE guid = ${guid} LIMIT 1;`);
  if (check.trim() !== "0") {
    await soapCommand(soapUrl, soapUser, soapPass, `.kick ${character}`).catch(() => {});
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const out = await execMysql(dbContainer, dbPass, `SELECT online FROM acore_characters.characters WHERE guid = ${guid} LIMIT 1;`);
    if (out.trim() === "0") return;
    await sleep(400);
  }
  throw new Error(`timed out waiting for ${character} (guid=${guid}) to log out (online=0)`);
}

/** Stage both 3-player Arena teams (6 PvP-geared Lv80 characters, pre-grouped beside Beka Zipwhistle). */
export async function stageArenaEval(
  opts: StageArenaOptions,
): Promise<{ members: Array<{ member: string; team: string; character: string; account: string; guid: number }> }> {
  const evalId = opts.evalId ?? ARENA_3V3_EVAL_ID;
  if (evalId !== ARENA_3V3_EVAL_ID) {
    throw new Error(`stageArenaEval supports "${ARENA_3V3_EVAL_ID}", got "${evalId}"`);
  }
  const roster = opts.members ?? ARENA_3V3_MEMBERS;
  const log = opts.log ?? ((line) => console.log(line));
  const execMysql = opts.deps?.execMysql ?? defaultExecMysql;
  const soapCommand = opts.deps?.soapCommand ?? defaultSoapCommand;
  const loadSdk = opts.deps?.loadSdk ?? defaultLoadSdk;
  const checkExists = opts.deps?.existsSync ?? existsSync;
  const sleep = opts.deps?.sleep ?? ((ms: number) => Bun.sleep(ms));
  const checkAborted = (phase: string) => {
    if (opts.signal?.aborted) {
      throw new Error(`Arena staging aborted (${phase})`);
    }
  };
  checkAborted("before-preflight");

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

  // ── Phase 0: Preflight ALL dependencies & account allowlist before any mutation ──
  for (const m of roster) {
    validateStageTarget(m.account, m.character);
  }
  if (!dbPass) throw new Error("WRATHBENCH_DB_ROOT_PASSWORD is unset (check WrathBench/.env)");
  if (!modSecret) throw new Error("WRATHBENCH_MODULE_SECRET is unset (required for guid-safe Arena staging)");
  if (!soapPass) throw new Error("WRATHBENCH_STAGER_PASSWORD (or WRATHBENCH_SOAP_PASSWORD) is unset (check WrathBench/.env)");
  if (!opts.deps?.loadSdk && !checkExists(sdkPath)) {
    throw new Error(`WrathBench SDK not found at ${sdkPath} (pass --wrathbench-dir <path>)`);
  }
  await soapCommand(soapUrl, soapUser, soapPass, ".server info");
  const sdk = await loadSdk(sdkPath);

  const lookupTarget = async (m: ArenaMemberSpec): Promise<StageTargetRow | null> => {
    const row = await execMysql(
      dbContainer,
      dbPass,
      `SELECT c.guid, c.account, c.race, c.class, c.online, UPPER(a.username) FROM acore_characters.characters c JOIN acore_auth.account a ON a.id = c.account WHERE c.name='${m.character}' LIMIT 1;`,
    );
    if (!row) return null;
    const [guidStr, accIdStr, raceStr, classStr, onlineStr, ownerAccount] = row.split(/\s+/);
    const guid = Number(guidStr);
    const accountId = Number(accIdStr);
    if (!ownerAccount || ownerAccount.toUpperCase() !== m.account.toUpperCase()) {
      throw new Error(`character "${m.character}" belongs to ${ownerAccount ?? "unknown"}, not ${m.account}`);
    }
    if (Number(onlineStr) !== 0) {
      throw new Error(`character "${m.character}" is currently online; log out before staging`);
    }
    if (Number(raceStr) !== m.race || Number(classStr) !== m.class) {
      throw new Error(`character "${m.character}" has race=${raceStr} class=${classStr}, expected race=${m.race} class=${m.class}`);
    }
    return { guid, accountId, characterName: m.character };
  };

  // Preflight any already-existing characters to fail before mutating if one is online or mismatched.
  const existingTargets = new Map<string, StageTargetRow | null>();
  for (const m of roster) {
    existingTargets.set(m.member, await lookupTarget(m));
  }

  // Preflight SDK module connectivity & auth for ALL accounts BEFORE any character creation or DB mutation.
  for (const m of roster) {
    checkAborted(`preflight-${m.member}`);
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const preflightClient = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account: m.account });
    try {
      // Connection verified cleanly.
    } finally {
      try {
        preflightClient.close();
      } catch {
        // Best-effort close.
      }
    }
  }

  const staged: Array<{ member: ArenaMemberSpec; target: StageTargetRow }> = [];

  for (const m of roster) {
    checkAborted(`before-${m.member}`);
    let target = existingTargets.get(m.member) ?? null;
    if (!target) {
      log(`[stage-arena] creating ${m.character} (${m.account}, ${m.raceName} ${m.className}) via SDK...`);
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
      const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account: m.account });
      try {
        await client.createSession({ character: m.character, race: m.race, class: m.class });
        await sleep(500);
      } finally {
        await client.logout().catch(() => {});
        client.close();
      }
      const createdRow = await execMysql(
        dbContainer,
        dbPass,
        `SELECT c.guid, c.account, c.race, c.class, UPPER(a.username) FROM acore_characters.characters c JOIN acore_auth.account a ON a.id = c.account WHERE c.name='${m.character}' LIMIT 1;`,
      );
      if (!createdRow) throw new Error(`failed to create character "${m.character}" on ${m.account}`);
      const [gStr, aStr, rStr, cStr, ownerAccount] = createdRow.split(/\s+/);
      const guid = Number(gStr);
      const accountId = Number(aStr);
      if (!ownerAccount || ownerAccount.toUpperCase() !== m.account.toUpperCase()) {
        throw new Error(`created character "${m.character}" belongs to ${ownerAccount ?? "unknown"}, expected ${m.account}`);
      }
      if (Number(rStr) !== m.race || Number(cStr) !== m.class) {
        throw new Error(
          `created character "${m.character}" has race=${rStr} class=${cStr}, expected race=${m.race} class=${m.class}`,
        );
      }
      if (!Number.isInteger(guid) || guid <= 0 || !Number.isInteger(accountId) || accountId <= 0) {
        throw new Error(`invalid created character row for "${m.character}": "${createdRow}"`);
      }
      await kickAndWaitOffline(execMysql, soapCommand, sleep, dbContainer, dbPass, soapUrl, soapUser, soapPass, guid, m.character);
      target = { guid, accountId, characterName: m.character };
    }

    // Phase 1: Transactional offline reset -> Lv80, Stormwind Keep, clean spells/skills/inventory.
    log(`[stage-arena] resetting ${m.character} (guid=${target.guid}, ${m.account}, ${m.team}/${m.arenaClass}) -> Lv80 PvP`);
    await execMysql(dbContainer, dbPass, buildArenaOfflineResetSql(target, m));

    // Phase 2 (Round 1): Grant 2× Netherweave Bags first so 15–17 PvP items fit cleanly.
    {
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
      const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account: m.account });
      try {
        await client.createSession({ character: m.character });
        for (const bagId of ARENA_STARTER_BAGS) {
          await soapCommand(soapUrl, soapUser, soapPass, `.additem ${m.character} ${bagId} 1`);
        }
        await sleep(400);
      } finally {
        await client.logout().catch(() => {});
        client.close();
      }
      await kickAndWaitOffline(execMysql, soapCommand, sleep, dbContainer, dbPass, soapUrl, soapUser, soapPass, target.guid, m.character);
      await execMysql(dbContainer, dbPass, buildArenaEquipBagsSql(target, m));
    }

    // Phase 3 (Round 2): Grant full Furious Gladiator PvP gear + Medallion of the Alliance + Battlemaster trinket.
    {
      const loadout = ARENA_PVP_LOADOUTS[m.arenaClass];
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
      const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account: m.account });
      try {
        await client.createSession({ character: m.character });
        for (const g of loadout.gear) {
          await soapCommand(soapUrl, soapUser, soapPass, `.additem ${m.character} ${g.itemId} 1`);
        }
        await sleep(500);
      } finally {
        await client.logout().catch(() => {});
        client.close();
      }
      await kickAndWaitOffline(execMysql, soapCommand, sleep, dbContainer, dbPass, soapUrl, soapUser, soapPass, target.guid, m.character);
      await execMysql(dbContainer, dbPass, buildArenaEquipGearSql(target, m));
    }

    // Phase 4: Verify exact equipped PvP gear + 2 bags before proceeding.
    const invRows = await execMysql(
      dbContainer,
      dbPass,
      `SELECT ci.bag, ci.slot, ii.itemEntry FROM acore_characters.character_inventory ci JOIN acore_characters.item_instance ii ON ii.guid = ci.item WHERE ci.guid = ${target.guid} ORDER BY ci.bag, ci.slot;`,
    );
    verifyArenaInventoryRows(m, invRows);
    staged.push({ member: m, target });
  }

  // Phase 5: Form Team Alpha (3-man party) and Team Beta (3-man party) via client SDK so group GUIDs persist cleanly.
  const teams: readonly (readonly ArenaMemberSpec[])[] = [
    roster.filter((m) => m.team === "alpha"),
    roster.filter((m) => m.team === "beta"),
  ];
  for (const teamMembers of teams) {
    if (teamMembers.length < 2) continue;
    const teamName = teamMembers[0]!.team;
    checkAborted(`before-party-${teamName}`);
    log(`[stage-arena] forming 3-player party for Team ${teamName} (${teamMembers.map((m) => m.character).join(", ")})...`);
    const clients: Array<{ m: ArenaMemberSpec; target: StageTargetRow; client: ArenaSdkClient }> = [];
    let primaryErr: unknown = null;
    try {
      for (const m of teamMembers) {
        const entry = staged.find((s) => s.member.member === m.member)!;
        const token = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
        // Track socket immediately after connect so finally closes it even if createSession throws.
        const client = await sdk.connect({ baseUrl: moduleUrl, token, secret: modSecret, account: m.account });
        clients.push({ m, target: entry.target, client });
        await client.createSession({ character: m.character });
      }
      const leader = clients[0]!;
      for (const follower of clients.slice(1)) {
        await leader.client.inviteToGroup(follower.m.character);
        await sleep(300);
        await follower.client.acceptGroupInvite();
        await sleep(300);
      }
      await sleep(500);
    } catch (err) {
      primaryErr = err;
      throw err;
    } finally {
      for (const c of clients) {
        await c.client.logout().catch(() => {});
        try {
          c.client.close();
        } catch {
          // Best-effort socket close.
        }
      }
      for (const c of clients) {
        try {
          await kickAndWaitOffline(
            execMysql,
            soapCommand,
            sleep,
            dbContainer,
            dbPass,
            soapUrl,
            soapUser,
            soapPass,
            c.target.guid,
            c.m.character,
          );
        } catch (kickErr) {
          if (primaryErr === null) throw kickErr;
        }
      }
    }
  }

  log(
    `[stage-arena] ready: ${staged.length} PvP-geared combatants grouped (Alpha: ${ARENA_TEAM_ALPHA.map((m) => m.character).join("/")} vs Beta: ${ARENA_TEAM_BETA.map((m) => m.character).join("/")}) beside ${ARENA_BATTLEMASTER.name}`,
  );
  return {
    members: staged.map((s) => ({
      member: s.member.member,
      team: s.member.team,
      character: s.member.character,
      account: s.member.account,
      guid: s.target.guid,
    })),
  };
}
