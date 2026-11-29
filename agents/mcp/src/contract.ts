// Contract mode (#232): WOW_AGENT_CONTRACT names the observation contract a run keeps to, the same
// setting the client takes (`--agent-contract`, or the same variable). The client turns off the
// assists that know more than a 3.3.5a client could, each refusing with the reason; this server
// leaves them out of what it tells the agent and reports the contract in status. Every request its
// AgentClient makes (the tools, the scorecard and the judge alike) names the contract in
// `X-Agent-Contract`, which the client refuses unless it keeps the same one, and is held back until
// `/status` says it does, for a client too old to know the header.

import type { AgentClient } from "./client.ts";

/** The contracts a run can keep to: the client's `--agent-contract` names. */
export const CONTRACTS = ["wrathbench"] as const;
export type Contract = (typeof CONTRACTS)[number];

/** `WOW_AGENT_CONTRACT`'s contract; unset or empty is none, an unknown name an error. */
export function contractFromEnv(value: string | undefined): Contract | undefined {
  const name = value?.trim().toLowerCase();
  if (!name) return undefined;
  const known = CONTRACTS.find((c) => c === name);
  if (!known) {
    throw new Error(`WOW_AGENT_CONTRACT is not a contract: ${JSON.stringify(value)} (known: ${CONTRACTS.join(", ")})`);
  }
  return known;
}

/** What the lua tool says of contract mode, where it would describe the assists that are off. */
export function contractNote(contract: Contract): string {
  return `
Contract mode (${contract}): this run keeps to WrathBench's observation contract, what a 3.3.5a client connected to your character could know. AgentServices and AgentPath answer nil, "off in contract mode (${contract}): <why>": find vendors, trainers and flight masters in sight (AgentNearby, AgentFindNpc). Routes come from the client's own mmaps only; AgentMoveTo returns {complete} without the corners, and AgentWalk() has no route. AgentTaxiNodes and Taxi.known() list only the flight paths you know. AgentContract() returns "${contract}".`;
}

/** How long a client's matching contract is trusted before /status is read again (ms). */
export const CONTRACT_CHECK_MS = 30_000;

interface ContractStatus {
  contract?: { name?: unknown } | null;
  /** Seconds since the client started: smaller than last time, it restarted. */
  time?: unknown;
}

/** Checks, before any request but `/status`, that the client keeps the same contract (`AgentClient`
 *  holds one; the client's own `X-Agent-Contract` check is the one a client cannot miss). */
export class ContractGuard {
  readonly contract: Contract;
  readonly #client: Pick<AgentClient, "status">;
  readonly #now: () => number;
  #checkedAt: number | undefined;
  #clientTime: number | undefined;

  constructor(contract: Contract, client: Pick<AgentClient, "status">, now: () => number = Date.now) {
    this.contract = contract;
    this.#client = client;
    this.#now = now;
  }

  /** Check again on the next call: the client could not be reached, refused, or restarted. */
  forget(): void {
    this.#checkedAt = undefined;
  }

  /** A `/status` read anywhere: a client whose clock went back has restarted, and may have come
   *  back without the contract. */
  observe(status: unknown): void {
    const time = (status as ContractStatus | null)?.time;
    if (typeof time !== "number") return;
    if (this.#clientTime !== undefined && time < this.#clientTime) this.forget();
    this.#clientTime = time;
  }

  /** Resolves when the client reports this contract (read at most every CONTRACT_CHECK_MS);
   *  throws, saying how to start the client, when it reports another or none. */
  async check(): Promise<void> {
    const at = this.#now();
    if (this.#checkedAt !== undefined && at - this.#checkedAt < CONTRACT_CHECK_MS) return;
    const status = (await this.#client.status()) as ContractStatus | null;
    this.observe(status);
    const got = status?.contract?.name;
    if (got !== this.contract) {
      this.#checkedAt = undefined;
      const reports = typeof got === "string" ? `contract ${got}` : "no contract";
      throw new Error(
        `contract mode (${this.contract}) is on here, but the client reports ${reports}: start it with --agent-contract ${this.contract} (or WOW_AGENT_CONTRACT=${this.contract})`,
      );
    }
    this.#checkedAt = at;
  }
}
