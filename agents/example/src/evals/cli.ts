// CLI subcommands for `bun run agent eval <run|list|score>`.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ARENA_3V3_EVAL_ID,
  DEADMINES_EVAL_ID,
  getEval,
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_EVAL_ID,
  KHARANOS_SMITHING_EVAL_ID,
  listEvalRuns,
  NORTHSHIRE_EVAL_ID,
  scoreSessionDir,
  type EvalScore,
} from "../../../console/server/evals.ts";
import { targets, tokenFor } from "../dashboard.ts";
import { stateHome, urlOf } from "../manager.ts";
import { ArenaMatchError, formatArenaSummary, runArenaEval } from "./arena.ts";
import { parseAutoRecordCli } from "./auto-record.ts";
import { DEFAULT_CODEX_MODEL } from "./drivers/codex.ts";
import { formatPartySummary, runPartyEval } from "./party.ts";
import { EVAL_DRIVERS, runEval } from "./runner.ts";
import { stageArenaEval } from "./stage-arena.ts";
import { stageProfessionEval } from "./stage-profession.ts";

const EVAL_USAGE = `Usage:
  bun run agent eval list
  bun run agent eval score <wrath-session-dir> [--eval ${NORTHSHIRE_EVAL_ID}|${KHARANOS_SMITHING_EVAL_ID}|${DEADMINES_EVAL_ID}|${ICECROWN_CITADEL_EVAL_ID}|${ICECROWN_CITADEL_25_EVAL_ID}|${ARENA_3V3_EVAL_ID}]
  bun run agent eval stage --eval ${KHARANOS_SMITHING_EVAL_ID} --account <EVAL01|SMOKE1|...> --character <Name> [--wrathbench-dir <path>]
  bun run agent eval stage --eval ${ARENA_3V3_EVAL_ID} [--wrathbench-dir <path>]
  bun run agent eval run [--eval ${NORTHSHIRE_EVAL_ID}|${KHARANOS_SMITHING_EVAL_ID}|${DEADMINES_EVAL_ID}|${ICECROWN_CITADEL_EVAL_ID}|${ICECROWN_CITADEL_25_EVAL_ID}|${ARENA_3V3_EVAL_ID}] [--driver claude|codex|stub] [--model sonnet|${DEFAULT_CODEX_MODEL}|<id>]
                         [--agent <name> | --url <http://127.0.0.1:PORT> --token-file <path>]
                         [--character <name>] [--fresh] [--minutes 90] [--max-turns <n>] [--max-cost-usd <n>]
                         [--record-on-start] [--record-on-instance] [--record-on-area <id,...>]
                         [--record-on-boss <entry|name|any,...>] [--record-on-boss-kill <entry|name|any,...>]
                         [--record-seconds <n>] [--record-scale <0.1..1>]
                         [--allow-autoplay] [--allow-existing] [--no-contract] [--effort low|medium|high|max]
  bun run agent eval party [--eval ${DEADMINES_EVAL_ID}|${ICECROWN_CITADEL_EVAL_ID}|${ICECROWN_CITADEL_25_EVAL_ID}] [--driver claude|codex|stub] [--model sonnet|${DEFAULT_CODEX_MODEL}|<id>]
                           [--server 127.0.0.1:3724] [--realm WrathBench] [--binary <path>] [--data <path>] [--mmaps <path>]
                           [--headed tank,healer] [--plus] [--members tank,healer,...] [--hybrid] [--light-module-url <url>] [--light-model <id>] [--base-port 17991]
                           [--record-on-start] [--record-on-instance] [--record-on-area <id,...>]
                           [--record-on-boss <entry|name|any,...>] [--record-on-boss-kill <entry|name|any,...>]
                           [--record-members tank,healer|all] [--record-seconds <n>] [--record-scale <0.1..1>]
                           [--stage] [--wrathbench-dir <path>] [--minutes 240] [--max-turns <n>] [--max-cost-usd <n>] [--effort low|medium|high|max]
  bun run agent eval arena [--driver claude|codex|stub] [--model sonnet|${DEFAULT_CODEX_MODEL}|<id>]
                           [--driver-a claude|codex|stub] [--model-a <id>] [--driver-b claude|codex|stub] [--model-b <id>]
                           [--server 127.0.0.1:3724] [--realm WrathBench] [--binary <path>] [--data <path>] [--mmaps <path>]
                           [--headed alphawar,betawar] [--plus] [--base-port 17991] [--stage] [--wrathbench-dir <path>]
                           [--record-on-start] [--record-members alphawar,betawar|all] [--record-seconds <n>] [--record-scale <0.1..1>]
                           [--minutes 15] [--max-turns <n>] [--max-cost-usd <n>] [--effort low|medium|high|max]`;

function formatScoreTable(score: EvalScore): string {
  const r = score.rubric;
  const lines = [
    `Eval: ${score.evalId}  |  Total: ${score.total}/100  (${score.passed ? "PASSED" : "INCOMPLETE"})`,
    `  ${(r.goal.label ?? "Goal").padEnd(22)} ${String(r.goal.score).padStart(4)}/${r.goal.max}   ${r.goal.detail}`,
    `  ${(r.quests.label ?? "Quests").padEnd(22)} ${String(r.quests.score).padStart(4)}/${r.quests.max}   ${r.quests.detail}`,
    `  ${(r.progression.label ?? "Progression").padEnd(22)} ${String(r.progression.score).padStart(4)}/${r.progression.max}   ${r.progression.detail}`,
    `  ${(r.survival.label ?? "Survival").padEnd(22)} ${String(r.survival.score).padStart(4)}/${r.survival.max}   ${r.survival.detail}`,
    `  ${(r.speed.label ?? "Speed").padEnd(22)} ${String(r.speed.score).padStart(4)}/${r.speed.max}   ${r.speed.detail}`,
  ];
  return lines.join("\n");
}

export async function evalCommand(argv: string[], home = stateHome()): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(EVAL_USAGE);
    return;
  }

  if (sub === "list") {
    const runs = listEvalRuns(home);
    if (!runs.length) {
      console.log("No eval runs yet. Start one with: bun run agent eval run --driver stub --agent <name>");
      return;
    }
    for (const { run, score } of runs) {
      const pts = score ? `${score.total.toFixed(1).padStart(5)}/100` : "    –/100";
      const quests = score ? `${score.coreQuestsDone}/${score.coreQuestsTotal}q` : "–";
      const cost = run.costUsd != null ? `$${run.costUsd.toFixed(2)}` : "–";
      console.log(
        `${run.id.padEnd(44)} ${run.status.padEnd(8)} ${pts}  ${quests.padEnd(6)} ${run.driver}:${run.model.padEnd(18)} ${cost}`,
      );
    }
    return;
  }

  if (sub === "score") {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { eval: { type: "string" } },
      allowPositionals: true,
    });
    const dir = positionals[0];
    if (!dir) throw new Error(EVAL_USAGE);
    const { score, toolCalls, character } = scoreSessionDir(resolve(dir), {
      ...(values.eval ? { evalId: values.eval } : {}),
    });
    console.log(`Character: ${character?.name ?? "?"}  |  Tool calls: ${toolCalls}`);
    console.log(formatScoreTable(score));
    return;
  }

  if (sub === "stage") {
    const { values } = parseArgs({
      args: rest,
      options: {
        eval: { type: "string" },
        account: { type: "string" },
        character: { type: "string" },
        "wrathbench-dir": { type: "string" },
        "db-container": { type: "string" },
        "soap-url": { type: "string" },
        "module-url": { type: "string" },
      },
      allowPositionals: false,
    });
    const evalId = values.eval ?? KHARANOS_SMITHING_EVAL_ID;
    const repoRoot = resolve(import.meta.dir, "..", "..", "..", "..");
    const wbDirRaw = values["wrathbench-dir"] ?? process.env.WRATHBENCH_DIR ?? join(repoRoot, "..", "WrathBench");
    if (evalId === ARENA_3V3_EVAL_ID) {
      await stageArenaEval({
        evalId,
        wrathbenchDir: resolve(wbDirRaw),
        ...(values["db-container"] ? { dbContainer: values["db-container"] } : {}),
        ...(values["soap-url"] ? { soapUrl: values["soap-url"] } : {}),
        ...(values["module-url"] ? { moduleUrl: values["module-url"] } : {}),
      });
      return;
    }
    if (!values.account || !values.character) {
      throw new Error("pass --account <ACC> and --character <Name>");
    }
    await stageProfessionEval({
      evalId,
      account: values.account,
      character: values.character,
      wrathbenchDir: resolve(wbDirRaw),
      ...(values["db-container"] ? { dbContainer: values["db-container"] } : {}),
      ...(values["soap-url"] ? { soapUrl: values["soap-url"] } : {}),
      ...(values["module-url"] ? { moduleUrl: values["module-url"] } : {}),
    });
    return;
  }

  if (sub === "arena") {
    const { values } = parseArgs({
      args: rest,
      options: {
        driver: { type: "string" },
        model: { type: "string" },
        "driver-a": { type: "string" },
        "model-a": { type: "string" },
        "driver-b": { type: "string" },
        "model-b": { type: "string" },
        effort: { type: "string" },
        server: { type: "string" },
        realm: { type: "string" },
        binary: { type: "string" },
        data: { type: "string" },
        mmaps: { type: "string" },
        headed: { type: "string" },
        plus: { type: "boolean" },
        "base-port": { type: "string" },
        stage: { type: "boolean" },
        "wrathbench-dir": { type: "string" },
        minutes: { type: "string" },
        "idle-minutes": { type: "string" },
        "max-turns": { type: "string" },
        "max-cost-usd": { type: "string" },
        "allow-autoplay": { type: "boolean" },
        "allow-existing": { type: "boolean" },
        "no-contract": { type: "boolean" },
        "record-on-start": { type: "boolean" },
        "record-members": { type: "string" },
        "record-seconds": { type: "string" },
        "record-scale": { type: "string" },
      },
      allowPositionals: false,
    });

    const driverA = values["driver-a"] ?? values.driver ?? "claude";
    const driverB = values["driver-b"] ?? values.driver ?? driverA;
    for (const d of [driverA, driverB]) {
      if (!EVAL_DRIVERS[d]) {
        throw new Error(`unknown driver "${d}" (available: ${Object.keys(EVAL_DRIVERS).join(", ")})`);
      }
    }
    const defaultModelFor = (d: string) => (d === "stub" ? "stub" : d === "codex" ? DEFAULT_CODEX_MODEL : "sonnet");
    const modelA = values["model-a"] ?? values.model ?? defaultModelFor(driverA);
    const modelB = values["model-b"] ?? values.model ?? defaultModelFor(driverB);

    const repoRoot = resolve(import.meta.dir, "..", "..", "..", "..");
    const defaultBinCandidates = [
      join(repoRoot, "target", "manager", "bin", "wrathplus"),
      join(repoRoot, "target", "play", "wrathplus"),
    ];
    const binary = resolve(values.binary ?? defaultBinCandidates.find((p) => existsSync(p)) ?? defaultBinCandidates[0]!);
    const dataRaw = values.data ?? process.env.WOW_DATA;
    if (!dataRaw) throw new Error("pass --data <path/to/Data> or set WOW_DATA");
    const dataDir = resolve(dataRaw);
    const mmapsRaw = values.mmaps ?? process.env.WOW_NAV_MMAPS;
    const mmapsDir = mmapsRaw && existsSync(mmapsRaw) ? resolve(mmapsRaw) : undefined;
    const wbDirRaw = values["wrathbench-dir"] ?? process.env.WRATHBENCH_DIR ?? join(repoRoot, "..", "WrathBench");

    const basePort = values["base-port"] ? Number(values["base-port"]) : undefined;
    if (basePort !== undefined && !(basePort > 0 && basePort < 65500)) throw new Error("--base-port must be 1..65499");
    const minutes = values.minutes ? Number(values.minutes) : undefined;
    if (minutes !== undefined && !(minutes > 0)) throw new Error("--minutes must be > 0");
    const idleMinutes = values["idle-minutes"] ? Number(values["idle-minutes"]) : undefined;
    const maxTurns = values["max-turns"] ? Number(values["max-turns"]) : undefined;
    const maxCostUsd = values["max-cost-usd"] ? Number(values["max-cost-usd"]) : undefined;
    if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    const effort = values.effort as "low" | "medium" | "high" | "max" | undefined;
    const headedMembers = values.headed ? values.headed.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const { autoRecord, recordMembers } = parseAutoRecordCli(values, getEval(ARENA_3V3_EVAL_ID));

    try {
      const summary = await runArenaEval({
        home,
        teamA: { driver: driverA, model: modelA, effort },
        teamB: { driver: driverB, model: modelB, effort },
        server: values.server ?? "127.0.0.1:3724",
        realm: values.realm ?? "WrathBench",
        binary,
        dataDir,
        mmapsDir,
        basePort,
        headedMembers,
        plus: Boolean(values.plus),
        stage: Boolean(values.stage),
        wrathbenchDir: resolve(wbDirRaw),
        contract: values["no-contract"] ? null : "wrathbench",
        autoplay: Boolean(values["allow-autoplay"]),
        allowExisting: Boolean(values["allow-existing"]),
        ...(autoRecord ? { autoRecord } : {}),
        ...(recordMembers ? { recordMembers } : {}),
        ...(minutes !== undefined ? { maxDurationMs: minutes * 60_000 } : {}),
        ...(idleMinutes !== undefined ? { idleMs: idleMinutes * 60_000 } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      });

      console.log("");
      console.log(formatArenaSummary(summary));
      if (summary.outcome === "incomplete") {
        throw new Error(`Arena match ${summary.matchId} ended incomplete`);
      }
      return;
    } catch (err) {
      if (err instanceof ArenaMatchError) {
        console.log("");
        console.log(formatArenaSummary(err.summary));
      }
      throw err;
    }
  }

  if (sub === "party") {
    const { values } = parseArgs({
      args: rest,
      options: {
        eval: { type: "string" },
        driver: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        server: { type: "string" },
        realm: { type: "string" },
        binary: { type: "string" },
        data: { type: "string" },
        mmaps: { type: "string" },
        headed: { type: "string" },
        plus: { type: "boolean" },
        members: { type: "string" },
        hybrid: { type: "boolean" },
        "light-module-url": { type: "string" },
        "light-model": { type: "string" },
        "base-port": { type: "string" },
        stage: { type: "boolean" },
        "wrathbench-dir": { type: "string" },
        "wrathbench-network": { type: "string" },
        minutes: { type: "string" },
        "idle-minutes": { type: "string" },
        "max-turns": { type: "string" },
        "max-cost-usd": { type: "string" },
        "allow-autoplay": { type: "boolean" },
        "allow-existing": { type: "boolean" },
        "no-contract": { type: "boolean" },
        "record-on-start": { type: "boolean" },
        "record-on-instance": { type: "boolean" },
        "record-on-area": { type: "string" },
        "record-on-boss": { type: "string" },
        "record-on-boss-kill": { type: "string" },
        "record-members": { type: "string" },
        "record-seconds": { type: "string" },
        "record-scale": { type: "string" },
      },
      allowPositionals: false,
    });

    const driver = values.driver ?? "claude";
    if (!EVAL_DRIVERS[driver]) {
      throw new Error(`unknown --driver "${driver}" (available: ${Object.keys(EVAL_DRIVERS).join(", ")})`);
    }
    const defaultModel = driver === "stub" ? "stub" : driver === "codex" ? DEFAULT_CODEX_MODEL : "sonnet";
    const model = values.model ?? defaultModel;

    const repoRoot = resolve(import.meta.dir, "..", "..", "..", "..");
    const defaultBinCandidates = [
      join(repoRoot, "target", "manager", "bin", "wrathplus"),
      join(repoRoot, "target", "play", "wrathplus"),
    ];
    const binary = resolve(values.binary ?? defaultBinCandidates.find((p) => existsSync(p)) ?? defaultBinCandidates[0]!);
    const dataRaw = values.data ?? process.env.WOW_DATA;
    if (!dataRaw) throw new Error("pass --data <path/to/Data> or set WOW_DATA");
    const dataDir = resolve(dataRaw);
    const mmapsRaw = values.mmaps ?? process.env.WOW_NAV_MMAPS;
    const mmapsDir = mmapsRaw && existsSync(mmapsRaw) ? resolve(mmapsRaw) : undefined;
    const wbDirRaw = values["wrathbench-dir"] ?? process.env.WRATHBENCH_DIR ?? join(repoRoot, "..", "WrathBench");

    const basePort = values["base-port"] ? Number(values["base-port"]) : undefined;
    if (basePort !== undefined && !(basePort > 0 && basePort < 65500)) throw new Error("--base-port must be 1..65499");
    const minutes = values.minutes ? Number(values.minutes) : undefined;
    if (minutes !== undefined && !(minutes > 0)) throw new Error("--minutes must be > 0");
    const idleMinutes = values["idle-minutes"] ? Number(values["idle-minutes"]) : undefined;
    const maxTurns = values["max-turns"] ? Number(values["max-turns"]) : undefined;
    const maxCostUsd = values["max-cost-usd"] ? Number(values["max-cost-usd"]) : undefined;
    if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    const effort = values.effort as "low" | "medium" | "high" | "max" | undefined;

    const headedMembers = values.headed ? values.headed.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const memberFilter = values.members ? values.members.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const evalId = values.eval ?? DEADMINES_EVAL_ID;
    const { autoRecord, recordMembers } = parseAutoRecordCli(values, getEval(evalId));

    const summary = await runPartyEval({
      home,
      evalId,
      driver,
      model,
      effort,
      server: values.server ?? "127.0.0.1:3724",
      realm: values.realm ?? "WrathBench",
      binary,
      dataDir,
      mmapsDir,
      basePort,
      headedMembers,
      plus: Boolean(values.plus),
      memberFilter,
      hybrid: Boolean(values.hybrid),
      ...(values["light-module-url"] ? { lightModuleUrl: values["light-module-url"] } : {}),
      ...(values["light-model"] ? { lightModel: values["light-model"] } : {}),
      stage: Boolean(values.stage),
      wrathbenchDir: resolve(wbDirRaw),
      wrathbenchNetwork: values["wrathbench-network"],
      contract: values["no-contract"] ? null : "wrathbench",
      autoplay: Boolean(values["allow-autoplay"]),
      allowExisting: Boolean(values["allow-existing"]),
      ...(autoRecord ? { autoRecord } : {}),
      ...(recordMembers ? { recordMembers } : {}),
      ...(minutes !== undefined ? { maxDurationMs: minutes * 60_000 } : {}),
      ...(idleMinutes !== undefined ? { idleMs: idleMinutes * 60_000 } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    });

    console.log("");
    console.log(formatPartySummary(summary));
    return;
  }

  if (sub === "run") {
    const { values } = parseArgs({
      args: rest,
      options: {
        eval: { type: "string" },
        driver: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        agent: { type: "string" },
        url: { type: "string" },
        "token-file": { type: "string" },
        character: { type: "string" },
        fresh: { type: "boolean" },
        minutes: { type: "string" },
        "idle-minutes": { type: "string" },
        "max-turns": { type: "string" },
        "max-cost-usd": { type: "string" },
        "allow-autoplay": { type: "boolean" },
        "allow-existing": { type: "boolean" },
        "no-contract": { type: "boolean" },
        "record-on-start": { type: "boolean" },
        "record-on-instance": { type: "boolean" },
        "record-on-area": { type: "string" },
        "record-on-boss": { type: "string" },
        "record-on-boss-kill": { type: "string" },
        "record-seconds": { type: "string" },
        "record-scale": { type: "string" },
      },
      allowPositionals: false,
    });

    const driver = values.driver ?? "claude";
    if (!EVAL_DRIVERS[driver]) {
      throw new Error(`unknown --driver "${driver}" (available: ${Object.keys(EVAL_DRIVERS).join(", ")})`);
    }
    const defaultModel = driver === "stub" ? "stub" : driver === "codex" ? DEFAULT_CODEX_MODEL : "sonnet";
    const model = values.model ?? defaultModel;

    let url = values.url?.trim();
    let token: string | undefined;
    let tokenFilePath: string | null = null;
    let agentId: string | null = null;

    if (values.agent) {
      const key = values.agent.toLowerCase();
      const target = targets(home).find((a) => a.account.toLowerCase() === key || a.name.toLowerCase() === key);
      if (!target) throw new Error(`No agent "${values.agent}": bun run agent list, or attach it in the console.`);
      url = urlOf(target);
      token = tokenFor(home, target);
      agentId = target.account;
    } else if (url && values["token-file"]) {
      tokenFilePath = resolve(values["token-file"]);
      token = readFileSync(tokenFilePath, "utf8").trim();
    } else {
      throw new Error("pass either --agent <name> or both --url <url> and --token-file <path>");
    }

    const minutes = values.minutes ? Number(values.minutes) : undefined;
    if (minutes !== undefined && !(minutes > 0)) throw new Error("--minutes must be > 0");
    const idleMinutes = values["idle-minutes"] ? Number(values["idle-minutes"]) : undefined;
    const maxTurns = values["max-turns"] ? Number(values["max-turns"]) : undefined;
    const maxCostUsd = values["max-cost-usd"] ? Number(values["max-cost-usd"]) : undefined;
    if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    const effort = values.effort as "low" | "medium" | "high" | "max" | undefined;
    const evalId = values.eval ?? NORTHSHIRE_EVAL_ID;
    const { autoRecord } = parseAutoRecordCli(values, getEval(evalId));

    const { run, score } = await runEval({
      home,
      evalId,
      driver,
      model,
      effort,
      url,
      token,
      tokenFile: tokenFilePath,
      agentId,
      contract: values["no-contract"] ? null : "wrathbench",
      autoplay: Boolean(values["allow-autoplay"]),
      allowExisting: Boolean(values["allow-existing"]),
      ...(autoRecord ? { autoRecord } : {}),
      ...(minutes !== undefined ? { maxDurationMs: minutes * 60_000 } : {}),
      ...(idleMinutes !== undefined ? { idleMs: idleMinutes * 60_000 } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      character: values.character,
      fresh: Boolean(values.fresh),
    });

    console.log("");
    console.log(`Run ${run.id} finished (${run.status}: ${run.endReason ?? "done"})`);
    console.log(formatScoreTable(score));
    return;
  }

  throw new Error(EVAL_USAGE);
}
