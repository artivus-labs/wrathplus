// CLI subcommands for `bun run agent eval <run|list|score>`.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { listEvalRuns, NORTHSHIRE_EVAL_ID, scoreSessionDir, type EvalScore } from "../../../console/server/evals.ts";
import { targets, tokenFor } from "../dashboard.ts";
import { stateHome, urlOf } from "../manager.ts";
import { DEFAULT_CODEX_MODEL } from "./drivers/codex.ts";
import { EVAL_DRIVERS, runEval } from "./runner.ts";

const EVAL_USAGE = `Usage:
  bun run agent eval list
  bun run agent eval score <wrath-session-dir>
  bun run agent eval run [--eval ${NORTHSHIRE_EVAL_ID}] [--driver claude|codex|stub] [--model sonnet|${DEFAULT_CODEX_MODEL}|<id>]
                         [--agent <name> | --url <http://127.0.0.1:PORT> --token-file <path>]
                         [--character <name>] [--fresh] [--minutes 90] [--max-turns <n>]
                         [--allow-autoplay] [--allow-existing] [--no-contract] [--effort low|medium|high|max]`;

function formatScoreTable(score: EvalScore): string {
  const r = score.rubric;
  const lines = [
    `Eval: ${score.evalId}  |  Total: ${score.total}/100  (${score.passed ? "PASSED" : "INCOMPLETE"})`,
    `  Goal        ${String(r.goal.score).padStart(4)}/${r.goal.max}   ${r.goal.detail}`,
    `  Quests      ${String(r.quests.score).padStart(4)}/${r.quests.max}   ${r.quests.detail}`,
    `  Progression ${String(r.progression.score).padStart(4)}/${r.progression.max}   ${r.progression.detail}`,
    `  Survival    ${String(r.survival.score).padStart(4)}/${r.survival.max}   ${r.survival.detail}`,
    `  Speed       ${String(r.speed.score).padStart(4)}/${r.speed.max}   ${r.speed.detail}`,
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
    const dir = rest[0];
    if (!dir) throw new Error(EVAL_USAGE);
    const { score, toolCalls, character } = scoreSessionDir(resolve(dir));
    console.log(`Character: ${character?.name ?? "?"}  |  Tool calls: ${toolCalls}`);
    console.log(formatScoreTable(score));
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
        "allow-autoplay": { type: "boolean" },
        "allow-existing": { type: "boolean" },
        "no-contract": { type: "boolean" },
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
    const effort = values.effort as "low" | "medium" | "high" | "max" | undefined;

    const { run, score } = await runEval({
      home,
      evalId: values.eval ?? NORTHSHIRE_EVAL_ID,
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
      ...(minutes !== undefined ? { maxDurationMs: minutes * 60_000 } : {}),
      ...(idleMinutes !== undefined ? { idleMs: idleMinutes * 60_000 } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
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
