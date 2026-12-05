// The HTTP client for the WrathPlus agent control port (crates/wrathplus-agent): a bearer token on
// every request, JSON answers, PNG screenshots.


import { type Contract, ContractGuard } from "./contract.ts";

/** A failed control-port call, with text fit to show an agent. */
export class AgentError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or undefined when the port could not be reached. */
    readonly status?: number,
    /** Structured control-port error, including candidates/suggestions. */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export interface EventsQuery {
  /** Cursor; omitted, the read starts from now. 0 is the whole retained buffer. */
  since?: number;
  wait_ms?: number;
  limit?: number;
  /** Only these events: whole names, or prefixes when they end in `_` or `*`. */
  names?: string[];
  /** Never these, in the same form. */
  exclude?: string[];
}

type Query = Record<string, number | string | undefined>;

/** A captured frame: the image and, from a client that reports it, its camera (`frame`). */
export interface Screenshot {
  png: Uint8Array;
  frame: unknown;
}

/** Longer than the port's own 60 s game timeout, so its 504 arrives before ours. */
const REQUEST_TIMEOUT_MS = 90_000;

export class AgentClient {
  readonly baseUrl: string;
  /** The contract every request expects (`contract.ts`): sent as `X-Agent-Contract`, which the
   *  client refuses unless it keeps the same one, and checked against `/status` first, for a
   *  client too old to know the header. Everything holding this client (the tools, the scorecard,
   *  the judge) is held to it. */
  readonly contract: Contract | undefined;
  readonly #token: string;
  readonly #guard: ContractGuard | undefined;
  readonly #shutdown = new AbortController();

  constructor(baseUrl: string, token: string, contract?: Contract) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.#token = token;
    this.contract = contract;
    this.#guard = contract ? new ContractGuard(contract, { status: () => this.#json("GET", "/status") }) : undefined;
  }

  /** Abort every in-flight and future control-port request (called during MCP shutdown). */
  cancelAll(): void {
    if (!this.#shutdown.signal.aborted) {
      this.#shutdown.abort(new Error("MCP server shutting down"));
    }
  }

  /** `GET /status`: client state and, in world, the player. */
  async status(): Promise<unknown> {
    const status = await this.#json("GET", "/status");
    this.#guard?.observe(status);
    return status;
  }

  /** `POST /lua[?budget=N]`: run a chunk in the UI's Lua VM. */
  lua(code: string, budget?: number): Promise<unknown> {
    return this.#json("POST", "/lua", { budget }, code);
  }

  /** `GET /events[?since=N][&wait_ms=M][&limit=K][&names=A,B_][&exclude=C*]`: UI events after a
   *  cursor (from now without one), long-polling, filtered by name. */
  events(query: EventsQuery = {}): Promise<unknown> {
    const { names, exclude, ...rest } = query;
    return this.#json("GET", "/events", {
      ...rest,
      names: names?.length ? names.join(",") : undefined,
      exclude: exclude?.length ? exclude.join(",") : undefined,
    });
  }

  /** `GET /lua/search?q=…[&kind=builtin,own,api][&limit=N]`: what exists to call. */
  luaSearch(q: string, kinds?: string[], limit?: number): Promise<unknown> {
    return this.#json("GET", "/lua/search", {
      q,
      kind: kinds?.length ? kinds.join(",") : undefined,
      limit,
    });
  }

  /** `GET /lua/doc?name=…`: one function's signature, doc and source, or a module's source. */
  luaDoc(name: string): Promise<unknown> {
    return this.#json("GET", "/lua/doc", { name });
  }

  /** `GET /files`: the agent's saved Lua modules. */
  modules(): Promise<unknown> {
    return this.#json("GET", "/files");
  }

  /** `GET /files/<name>`: one module's source. */
  async readModule(name: string): Promise<string> {
    return (await this.#request("GET", `/files/${encodeURIComponent(name)}`, {})).text();
  }

  /** `PUT /files/<name>`: save a module (does not reload it; AgentReload does). */
  saveModule(name: string, source: string): Promise<unknown> {
    return this.#json("PUT", `/files/${encodeURIComponent(name)}`, {}, source);
  }

  /** `DELETE /files/<name>`: remove a module's file (a loaded module stays loaded). */
  deleteModule(name: string): Promise<unknown> {
    return this.#json("DELETE", `/files/${encodeURIComponent(name)}`);
  }

  /** `GET /screenshot[?scale=S]`: the next rendered frame as PNG bytes, and its frame (the
   *  `X-Agent-Frame` header: number, image size, camera and player), or null from a client
   *  without one. */
  async screenshot(scale?: number): Promise<Screenshot> {
    const response = await this.#request("GET", "/screenshot", { scale });
    const type = response.headers.get("content-type") ?? "";
    if (!type.startsWith("image/png")) {
      throw new AgentError(`expected a PNG, got ${type || "no content type"}: ${await response.text()}`);
    }
    const header = response.headers.get("x-agent-frame");
    let frame: unknown = null;
    if (header) {
      try {
        frame = JSON.parse(header);
      } catch {
        frame = null;
      }
    }
    return { png: new Uint8Array(await response.arrayBuffer()), frame };
  }

  /** `GET /point?u=&v=[&frame=N]`: what is at pixel (u, v) of a screenshot. */
  point(u: number, v: number, frame?: number): Promise<unknown> {
    return this.#json("GET", "/point", { u, v, frame });
  }

  async #json(
    method: string,
    path: string,
    query: Query = {},
    body?: string,
  ): Promise<unknown> {
    const response = await this.#request(method, path, query, body);
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new AgentError(`${method} ${path}: answer was not JSON: ${text.slice(0, 500)}`);
    }
  }

  async #request(
    method: string,
    path: string,
    query: Query,
    body?: string,
  ): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    // Under a contract nothing but /status reaches a client before it has said it keeps it.
    if (this.#guard && !(method === "GET" && path === "/status")) await this.#guard.check();
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          ...(this.contract ? { "X-Agent-Contract": this.contract } : {}),
          ...(body === undefined ? {} : { "Content-Type": "text/plain; charset=utf-8" }),
        },
        body,
        signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.#shutdown.signal]),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#guard?.forget();
      throw new AgentError(
        `could not reach the WrathPlus client at ${this.baseUrl} (${reason}). ` +
          "It may not be running, or was started without --agent-port.",
      );
    }
    if (!response.ok) {
      // A refusal, a wrong token or a failing client: read its contract again before the next call.
      if (response.status === 401 || response.status === 409 || response.status >= 500) this.#guard?.forget();
      throw await httpError(method, path, response);
    }
    return response;
  }
}

async function httpError(method: string, path: string, response: Response): Promise<AgentError> {
  const text = await response.text();
  let detail = text;
  let details: unknown;
  try {
    const parsed: unknown = JSON.parse(text);
    details = parsed;
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      detail = String((parsed as { error: unknown }).error);
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  const hint =
    response.status === 401
      ? " (check WRATHPLUS_AGENT_TOKEN against the client's WOW_AGENT_TOKEN)"
      : response.status === 504
        ? " (the game loop is busy or stalled; try again)"
        : "";
  return new AgentError(
    `${method} ${path} failed with HTTP ${response.status}: ${detail || response.statusText}${hint}`,
    response.status,
    details,
  );
}
