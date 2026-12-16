// Lightweight stdio JSON-RPC 2.0 MCP client for direct-API eval drivers (Codex, Gemini,
// OpenRouter). Spawns `agents/mcp/src/index.ts`, filters exposed tools to an explicit allowlist,
// and closes stdin cleanly on shutdown so `wrath-session/1` always compresses & writes manifest.json.

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

export interface McpCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface McpConnectOptions {
  mcpEntry: string;
  /** Optional argv override (defaults to `["bun", "run", mcpEntry]`). */
  command?: string[];
  env: Record<string, string>;
  allowedTools?: ReadonlySet<string>;
  onStderr?: (line: string) => void;
  signal?: AbortSignal;
  /** Timeout for initial MCP handshake (`initialize`). Default: 15_000 ms. */
  initTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class McpStdioClient {
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly allowedTools?: ReadonlySet<string>;
  private nextId = 1;
  private closed = false;
  private processExited = false;
  private stdoutClosed = false;
  private closePromise: Promise<void> | null = null;
  private readonly stdoutLoop: Promise<void>;
  private readonly stderrLoop: Promise<void>;

  get isAlive(): boolean {
    return !this.closed && !this.processExited && !this.stdoutClosed;
  }

  private constructor(
    proc: Bun.Subprocess<"pipe", "pipe", "pipe">,
    allowedTools?: ReadonlySet<string>,
    onStderr?: (line: string) => void,
  ) {
    this.proc = proc;
    this.allowedTools = allowedTools;
    this.stdoutLoop = this.readStdout();
    this.stderrLoop = this.readStderr(onStderr);

    void this.proc.exited.then((code) => {
      this.processExited = true;
      const err = new Error(`MCP server exited unexpectedly (code ${code})`);
      for (const [id, req] of this.pending) {
        this.pending.delete(id);
        req.reject(err);
      }
    });
  }

  static async connect(opts: McpConnectOptions): Promise<McpStdioClient> {
    const childEnv: Record<string, string | undefined> = { ...process.env, ...opts.env };
    // Never let an inherited inline WRATHPLUS_AGENT_TOKEN override a per-member token file.
    if (childEnv.WRATHPLUS_AGENT_TOKEN_FILE && !opts.env?.WRATHPLUS_AGENT_TOKEN?.trim()) {
      delete childEnv.WRATHPLUS_AGENT_TOKEN;
    }
    const proc = Bun.spawn(opts.command ?? ["bun", "run", opts.mcpEntry], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv,
    });
    const client = new McpStdioClient(proc, opts.allowedTools, opts.onStderr);
    const initTimeout = AbortSignal.timeout(opts.initTimeoutMs ?? 15_000);
    const initSignal = opts.signal ? AbortSignal.any([opts.signal, initTimeout]) : initTimeout;

    try {
      await client.request(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "wrathplus-eval", version: "0.1.0" },
        },
        initSignal,
      );
      client.notify("notifications/initialized", {});
      return client;
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDef[]> {
    const res = (await this.request("tools/list", {}, signal)) as { tools?: unknown[] } | null;
    const raw = Array.isArray(res?.tools) ? res.tools : [];
    const out: McpToolDef[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const t = item as { name?: unknown; description?: unknown; inputSchema?: unknown };
      if (typeof t.name !== "string" || !t.name) continue;
      if (this.allowedTools && !this.allowedTools.has(t.name)) continue;
      out.push({
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
      });
    }
    return out;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    if (this.allowedTools && !this.allowedTools.has(name)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Tool "${name}" is not available in eval mode.` }],
      };
    }
    const res = (await this.request(
      "tools/call",
      { name, arguments: args },
      signal,
    )) as { content?: unknown[]; isError?: unknown } | null;
    const content = Array.isArray(res?.content) ? (res.content as McpContentBlock[]) : [];
    return { content, isError: Boolean(res?.isError) };
  }

  /** Close stdin cleanly so `agents/mcp/src/index.ts` flushes and writes `manifest.json`. */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      for (const [id, req] of this.pending) {
        this.pending.delete(id);
        req.reject(new Error("MCP client closed"));
      }
      try {
        await this.proc.stdin.end();
      } catch {
        // Stdin may already be closed.
      }
      const exitedCleanly = await this.waitForExit(5_000);
      if (!exitedCleanly) {
        try {
          this.proc.kill("SIGTERM");
        } catch {
          // Already dead.
        }
        const exitedTerm = await this.waitForExit(2_000);
        if (!exitedTerm) {
          try {
            this.proc.kill("SIGKILL");
          } catch {
            // Already dead.
          }
          await this.waitForExit(1_000);
        }
      }
      await Promise.allSettled([this.stdoutLoop, this.stderrLoop]);
    })();
    return this.closePromise;
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const winner = await Promise.race([
        this.proc.exited.then(() => "exited" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }),
      ]);
      return winner === "exited";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    this.proc.stdin.write(line);
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || this.stdoutClosed) return Promise.reject(new Error("MCP client is closed"));
    if (signal?.aborted) return Promise.reject(new Error("MCP request aborted"));

    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          reject(new Error("MCP request aborted"));
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      try {
        this.proc.stdin.write(payload);
      } catch (err) {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending) {
      this.pending.delete(id);
      req.reject(err);
    }
  }

  private writeJsonRpc(msg: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // Stdin closed during shutdown.
    }
  }

  private async readStdout(): Promise<void> {
    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          this.handleLine(line);
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail) this.handleLine(tail);
      this.stdoutClosed = true;
      if (!this.closed) {
        this.rejectAllPending(new Error("MCP server closed stdout unexpectedly"));
      }
    } catch (err) {
      this.stdoutClosed = true;
      if (!this.closed) {
        this.rejectAllPending(
          err instanceof Error ? err : new Error(`MCP stdout reader failed: ${String(err)}`),
        );
      }
    } finally {
      reader.releaseLock();
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as JsonRpcMessage;

    // Server-initiated request or notification (has `method`): never consume a pending client request.
    if (typeof msg.method === "string") {
      if (msg.id !== undefined && msg.id !== null) {
        if (msg.method === "ping") {
          this.writeJsonRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else {
          this.writeJsonRpc({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not supported by client: ${msg.method}` },
          });
        }
      }
      return;
    }

    // Client response envelope: must carry numeric id and either `result` or `error`.
    if (typeof msg.id !== "number") return;
    const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
    const hasError = Object.prototype.hasOwnProperty.call(msg, "error") && msg.error != null;
    if (!hasResult && !hasError) return;

    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    if (hasError) {
      const errObj = typeof msg.error === "object" ? msg.error : undefined;
      req.reject(new Error(errObj?.message || `MCP error ${errObj?.code ?? "unknown"}`));
    } else {
      req.resolve(msg.result);
    }
  }

  private async readStderr(onStderr?: (line: string) => void): Promise<void> {
    const reader = this.proc.stderr.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line && onStderr) onStderr(line);
        }
      }
      const tail = (buffer + decoder.decode()).trim();
      if (tail && onStderr) onStderr(tail);
    } catch {
      // Stream closed during shutdown.
    } finally {
      reader.releaseLock();
    }
  }
}
