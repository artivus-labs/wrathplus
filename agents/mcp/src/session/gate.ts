// Foreign-player identity gate for `wrath-session/1` (`docs/SESSION-FORMAT.md`, "Other players"):
// scrubs foreign player guids (hex and decimal) under guid-named keys/labels and foreign player
// names (whole word, >= 3 chars) from call args, results and rollover key.open copies, including
// key-order-independent harvesting of player CHAT_MSG_* events and fail-closed pre-identity
// protection, while preserving own character identity.

export const PLAYER_REF = "player";
export const MIN_NAME_CHARS = 3;

const WORD_RE = /\p{L}+/gu;
const GUID_KEY_RE = /^(?:[A-Za-z_]*guids?|mover)$/i;
const GUID_TOKEN = "(?:0x[0-9a-fA-F]+|\\d+)";
const GUID_TEXT_RE = new RegExp(
  `(\\bguid\\s+)(${GUID_TOKEN})\\b|(["']?\\b(?:[A-Za-z_]*guid|mover)["']?\\s*:\\s*["']?)(${GUID_TOKEN})\\b|(["']?\\b[A-Za-z_]*guids["']?\\s*:\\s*\\[)([^\\]]*)\\]`,
  "gi",
);
const GUID_LIST_ITEM_RE = /0x[0-9a-fA-F]+|\d+/g;

/** Player-originated WoW 3.3.5a chat events whose `args[1]` is the sending player's name. */
export const PLAYER_CHAT_EVENTS = new Set([
  "CHAT_MSG_SAY",
  "CHAT_MSG_YELL",
  "CHAT_MSG_WHISPER",
  "CHAT_MSG_WHISPER_INFORM",
  "CHAT_MSG_PARTY",
  "CHAT_MSG_PARTY_LEADER",
  "CHAT_MSG_RAID",
  "CHAT_MSG_RAID_LEADER",
  "CHAT_MSG_RAID_WARNING",
  "CHAT_MSG_GUILD",
  "CHAT_MSG_OFFICER",
  "CHAT_MSG_EMOTE",
  "CHAT_MSG_TEXT_EMOTE",
  "CHAT_MSG_CHANNEL",
  "CHAT_MSG_BATTLEGROUND",
  "CHAT_MSG_BATTLEGROUND_LEADER",
  "CHAT_MSG_AFK",
  "CHAT_MSG_DND",
]);

/** Parse a hex (`0x...`) or decimal uint64 GUID string, or null when invalid/zero. */
export function parseGuid(guid: string | null | undefined): bigint | null {
  if (typeof guid !== "string" || guid.length === 0) return null;
  if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(guid)) return null;
  try {
    const v = BigInt(guid);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

/** Whether a WoW 3.3.5a GUID (hex or decimal) has high word 0x0000 (a player character). */
export function isPlayerGuid(guid: string | null | undefined): boolean {
  const v = parseGuid(guid);
  if (v === null) return false;
  return (v >> 48n) === 0n;
}

/** Scan arbitrary text (JSON, pretty-printed JSON, multi-return `=> a, b`, or `--- console ---`
 *  `[log] {...}` lines) for balanced JSON objects/arrays and parse each valid value. */
function extractJsonPayloads(text: string): unknown[] {
  const out: unknown[] = [];
  const n = text.length;
  let i = 0;

  while (i < n) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }
    const open = ch;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;

    for (let j = i; j < n; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === open) {
        depth++;
      } else if (c === close) {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    if (end !== -1) {
      try {
        out.push(JSON.parse(text.slice(i, end + 1)));
        i = end + 1;
        continue;
      } catch {
        // Non-JSON bracketed text (e.g. `[log]`): advance by 1 so any JSON after/inside is still scanned.
      }
    }
    i++;
  }
  return out;
}

export class ForeignPlayerGate {
  #selfGuid: bigint | null = null;
  #selfName: string | null = null;
  readonly #ownGuids = new Set<bigint>();
  readonly #foreignGuids = new Set<bigint>();
  readonly #foreignNames = new Set<string>();

  /** Set the session's own character identity (never scrubbed). */
  setSelf(guid: string | null, name?: string | null): void {
    const parsed = parseGuid(guid);
    if (parsed !== null) {
      this.#selfGuid = parsed;
      this.#foreignGuids.delete(parsed);
    }
    if (name && name.length > 0) {
      this.#selfName = name;
      this.#foreignNames.delete(name);
    }
  }

  /** Mark another deployment session's GUID as own (never scrubbed). */
  noteOwn(guid: string): void {
    const parsed = parseGuid(guid);
    if (parsed !== null) {
      this.#ownGuids.add(parsed);
      this.#foreignGuids.delete(parsed);
    }
  }

  /** Register observed foreign player identities (guid and/or name). Own identity is ignored. */
  notePlayers(players: Iterable<{ guid?: string | null; name?: string | null }>): void {
    for (const p of players) {
      const g = parseGuid(p.guid);
      const isSelfByGuid = g !== null && this.#isOwnBigInt(g);
      const isSelfByName = typeof p.name === "string" && this.#selfName !== null && p.name === this.#selfName;
      if (isSelfByGuid || isSelfByName) continue;
      if (g !== null && (g >> 48n) === 0n) this.#foreignGuids.add(g);
      if (typeof p.name === "string" && p.name.length >= MIN_NAME_CHARS) this.#foreignNames.add(p.name);
    }
  }

  /** True when `guid` is a player GUID that does not belong to this session or its deployment.
   *  Fail-closed before own identity is established so pre-identity calls never leak foreign GUIDs. */
  isForeignGuid(guid: string): boolean {
    const v = parseGuid(guid);
    if (v === null) return false;
    if (this.#isOwnBigInt(v)) return false;
    if (this.#foreignGuids.has(v)) return true;
    return (v >> 48n) === 0n;
  }

  /** True when `word` is a registered foreign player name (whole word, case-sensitive, >= 3 chars). */
  isForeignName(word: string): boolean {
    if (word.length < MIN_NAME_CHARS) return false;
    if (this.#selfName !== null && word === this.#selfName) return false;
    return this.#foreignNames.has(word);
  }

  /** Scrub foreign player guids (in guid-keyed/labelled positions) and names from free text. */
  scrubText(text: string): string {
    // Always harvest structured player chat senders independent of key order and framing
    // (including multi-value `=>` returns and `[log]` console JSON) even before own identity is bound.
    for (const parsed of extractJsonPayloads(text)) {
      this.#harvestStructured(parsed);
    }
    this.#harvestFallbackSenders(text);

    const guidsScrubbed = text.replace(
      GUID_TEXT_RE,
      (
        whole,
        label: string | undefined,
        labelled: string | undefined,
        key: string | undefined,
        keyed: string | undefined,
        listOpen: string | undefined,
        list: string | undefined,
      ) => {
        if (labelled !== undefined) return this.isForeignGuid(labelled) ? `${label}${PLAYER_REF}` : whole;
        if (keyed !== undefined) return this.isForeignGuid(keyed) ? `${key}${PLAYER_REF}` : whole;
        if (list !== undefined) {
          const next = list.replace(GUID_LIST_ITEM_RE, (tok) => (this.isForeignGuid(tok) ? PLAYER_REF : tok));
          return `${listOpen}${next}]`;
        }
        return whole;
      },
    );
    return this.#scrubNames(guidsScrubbed);
  }

  /** Recursively scrub foreign player guids and names from structured JSON values and keys. */
  scrubValue<T>(value: T, guidKeyed = false): T {
    this.#harvestStructured(value);
    if (typeof value === "string") {
      if (guidKeyed && this.isForeignGuid(value)) return PLAYER_REF as T;
      return this.scrubText(value) as T;
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((v) => this.scrubValue(v, guidKeyed)) as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextKey = this.#scrubNames(k);
      out[nextKey] = this.scrubValue(v, GUID_KEY_RE.test(k));
    }
    return out as T;
  }

  #isOwnBigInt(v: bigint): boolean {
    return (this.#selfGuid !== null && v === this.#selfGuid) || this.#ownGuids.has(v);
  }

  #scrubNames(text: string): string {
    if (this.#foreignNames.size === 0) return text;
    return text.replace(WORD_RE, (word) => (this.isForeignName(word) ? PLAYER_REF : word));
  }

  /** Walk parsed JSON values (any key ordering, pretty-printed or compact) to harvest foreign
   *  player sender names/GUIDs from WoW `CHAT_MSG_*` event records and `sender`/`senderName` fields. */
  #harvestStructured(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) this.#harvestStructured(item);
      return;
    }
    const obj = value as Record<string, unknown>;
    const evName = typeof obj.event === "string" ? obj.event : null;
    if (evName && PLAYER_CHAT_EVENTS.has(evName) && Array.isArray(obj.args)) {
      const sender = typeof obj.args[1] === "string" ? obj.args[1] : null;
      const guid = typeof obj.args[11] === "string" ? obj.args[11] : null;
      if (sender || guid) this.notePlayers([{ name: sender, guid }]);
    }
    const senderField =
      typeof obj.sender === "string"
        ? obj.sender
        : typeof obj.senderName === "string"
          ? obj.senderName
          : null;
    const senderGuid = typeof obj.senderGuid === "string" ? obj.senderGuid : null;
    if (senderField || senderGuid) {
      this.notePlayers([{ name: senderField, guid: senderGuid }]);
    }
    for (const v of Object.values(obj)) this.#harvestStructured(v);
  }

  /** Fallback regex for non-JSON text containing `"sender":"Name"` or `"senderName":"Name"`. */
  #harvestFallbackSenders(text: string): void {
    if (!text.includes("sender")) return;
    const re = /"sender(?:Name)?"\s*:\s*"([^"\\]+)"/g;
    for (const m of text.matchAll(re)) {
      if (m[1]) this.notePlayers([{ name: m[1] }]);
    }
  }
}
