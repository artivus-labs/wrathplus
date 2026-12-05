// Foreign-player identity gate for `wrath-session/1` (`docs/SESSION-FORMAT.md`, "Other players"):
// scrubs foreign player guids (hex and decimal) under guid-named keys/labels and known foreign
// player names (whole word, >= 3 chars) from call args, results and rollover key.open copies,
// while preserving own character identity.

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
      const isSelfByName = typeof p.name === "string" && p.name === this.#selfName;
      if (isSelfByGuid || isSelfByName) continue;
      if (g !== null && (g >> 48n) === 0n) this.#foreignGuids.add(g);
      if (typeof p.name === "string" && p.name.length >= MIN_NAME_CHARS) this.#foreignNames.add(p.name);
    }
  }

  /** True when `guid` is a player GUID that does not belong to this session or its deployment. */
  isForeignGuid(guid: string): boolean {
    const v = parseGuid(guid);
    if (v === null) return false;
    if (this.#isOwnBigInt(v)) return false;
    if (this.#foreignGuids.has(v)) return true;
    // Once own GUID is bound, any other high-0x0000 player GUID under a guid-named key is foreign.
    return this.#selfGuid !== null && (v >> 48n) === 0n;
  }

  /** True when `word` is a registered foreign player name (whole word, case-sensitive, >= 3 chars). */
  isForeignName(word: string): boolean {
    if (word.length < MIN_NAME_CHARS) return false;
    if (word === this.#selfName) return false;
    return this.#foreignNames.has(word);
  }

  /** Scrub foreign player guids (in guid-keyed/labelled positions) and names from free text. */
  scrubText(text: string): string {
    if (this.#selfGuid === null && this.#foreignGuids.size === 0 && this.#foreignNames.size === 0) return text;
    // Detect foreign chat sender names embedded in serialized read_events JSON payloads so a
    // first-turn CHAT_MSG_* result is scrubbed even before the sampler sees that sender.
    this.#harvestChatSenders(text);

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
    if (this.#selfGuid === null && this.#foreignGuids.size === 0 && this.#foreignNames.size === 0) return value;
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
    return v === this.#selfGuid || this.#ownGuids.has(v);
  }

  #scrubNames(text: string): string {
    if (this.#foreignNames.size === 0) return text;
    return text.replace(WORD_RE, (word) => (this.isForeignName(word) ? PLAYER_REF : word));
  }

  /** Best-effort: extract foreign player sender names from serialized CHAT_MSG_* event objects. */
  #harvestChatSenders(text: string): void {
    if (!text.includes("CHAT_MSG_") || !this.#selfName) return;
    // Matches WoW chat event payloads like {"event":"CHAT_MSG_SAY","args":["hi","Stranger",...]}
    // or {"sender":"Stranger","senderGuid":"..."}.
    const chatEventRe = /"event"\s*:\s*"CHAT_MSG_(?:SAY|YELL|WHISPER|PARTY|PARTY_LEADER|RAID|RAID_LEADER|GUILD|EMOTE|CHANNEL)"[^}]{0,400}"args"\s*:\s*\[\s*"(?:\\.|[^"\\])*"\s*,\s*"([^"\\]+)"/g;
    for (const m of text.matchAll(chatEventRe)) {
      const sender = m[1];
      if (sender && sender !== this.#selfName && sender.length >= MIN_NAME_CHARS) {
        this.#foreignNames.add(sender);
      }
    }
    const senderKeyRe = /"sender(?:Name)?"\s*:\s*"([^"\\]+)"/g;
    for (const m of text.matchAll(senderKeyRe)) {
      const sender = m[1];
      if (sender && sender !== this.#selfName && sender.length >= MIN_NAME_CHARS) {
        this.#foreignNames.add(sender);
      }
    }
  }
}
