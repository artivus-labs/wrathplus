// Where an agent's harness logs are: the one contract shared by the console's records (an attached
// client's entry in `console/attached.json`, a launcher agent's `agents/<ACCOUNT>/agent.json`, both
// under `logs`), the Attach form, the server's validation and the log adapters. Named fields, so
// each path's role is never a guess. No Node imports: the browser app uses it too.
//
//   logs: { kind: "example" | "omp", paths: { notes?, state?, log?, usage?, judge? } }

export type LogKind = "example" | "omp";
export const LOG_KINDS: readonly LogKind[] = ["example", "omp"];
export const LOG_FIELDS = ["notes", "state", "log", "usage", "judge"] as const;
export type LogField = (typeof LOG_FIELDS)[number];

export interface LogSource { kind: LogKind; paths: Partial<Record<LogField, string>> }

/** Per kind: the fields it has, in form order, and the ones it needs (one of each group). */
export const LOG_FORM: Record<LogKind, { fields: LogField[]; needs: LogField[][] }> = {
  // The example harness: its notes folder (sessions/*.jsonl, todo.json, rules.json...), the
  // running.json folder when elsewhere, and the client's judge folder.
  example: { fields: ["notes", "state", "judge"], needs: [["notes"]] },
  // OMP: its state folder (agent.log, usage.jsonl, work/notes), or the files one by one.
  omp: { fields: ["state", "log", "usage", "notes", "judge"], needs: [["state", "log"]] },
};

export const LOG_LABELS: Record<LogField, string> = {
  notes: "Notes folder", state: "State folder", log: "Agent log", usage: "Usage log", judge: "Judge folder",
};

const absolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);

/** A log source as read back from a record: the kind and its non-empty string paths, or null when
 *  it names no usable source. Lenient: records written by hand still work. */
export function logSourceOf(value: unknown): LogSource | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { kind?: unknown; paths?: unknown };
  if (!LOG_KINDS.includes(v.kind as LogKind) || !v.paths || typeof v.paths !== "object" || Array.isArray(v.paths)) return null;
  const kind = v.kind as LogKind;
  const paths: LogSource["paths"] = {};
  for (const field of LOG_FIELDS) {
    const p = (v.paths as Record<string, unknown>)[field];
    if (typeof p === "string" && p) paths[field] = p;
  }
  if (!LOG_FORM[kind].needs.every((group) => group.some((f) => paths[f]))) return null;
  return { kind, paths };
}

/** A log source as the console writes it: only the kind's fields, full paths of at most 1,024
 *  characters, and its needed fields given. The error names what to fix. */
export function checkLogSource(value: unknown): { ok: true; source: LogSource } | { ok: false; error: string } {
  const v = (value ?? {}) as { kind?: unknown; paths?: unknown };
  if (!LOG_KINDS.includes(v.kind as LogKind)) return { ok: false, error: `Logs: a kind of ${LOG_KINDS.join(" or ")}.` };
  const kind = v.kind as LogKind;
  if (!v.paths || typeof v.paths !== "object" || Array.isArray(v.paths)) return { ok: false, error: "Logs: paths by name." };
  const paths: LogSource["paths"] = {};
  for (const [field, raw] of Object.entries(v.paths as Record<string, unknown>)) {
    if (raw == null || raw === "") continue;
    if (!LOG_FORM[kind].fields.includes(field as LogField)) return { ok: false, error: `Logs: ${kind} has no ${field} path.` };
    if (typeof raw !== "string" || !absolute(raw.trim()) || raw.length > 1024) {
      return { ok: false, error: `${LOG_LABELS[field as LogField]}: a full path.` };
    }
    paths[field as LogField] = raw.trim();
  }
  for (const group of LOG_FORM[kind].needs) {
    if (!group.some((f) => paths[f])) return { ok: false, error: `Logs: give the ${group.map((f) => LOG_LABELS[f].toLowerCase()).join(" or the ")}.` };
  }
  return { ok: true, source: { kind, paths } };
}
