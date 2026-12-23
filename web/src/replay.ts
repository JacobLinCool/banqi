// 回放連結：把發牌種子或編輯後的起始局面、規則與著法編進 `?r=`。
//
// 二進位格式（base64url，不補 =）：
//   byte 0      版本（1 或 2）
//   byte 1      bit0 模式（0 人機、1 電腦對戰）、bit1 先手座位、bit2–3 A（或人機的電腦）思考時間、bit4–5 B 思考時間、bit6–7 A/B 模型（0 Light、1 Lightning）
//   byte 2–5    種子（u32 little-endian）
//   僅版本 2    選項（1 byte）、著法數（u16 little-endian）
//              如有殘局，再附先走顏色、和棋計數與 32 格棋子（各 1 byte）
//   其後        每步 10 bits：from（5）| to（5），翻子 from == to；位元組尾端補零（不足 10 bits，不會多解出一步）

import type { EngineModels } from "./shared";

export const THINK_TIMES = [500, 2000, 5000, 10000] as const;
export const INVENTORY: readonly number[] = [1, 2, 2, 2, 2, 2, 5, 1, 2, 2, 2, 2, 2, 5];

export interface Position {
  /** 0–13 明子、15 空格、16–29 指定的暗子（原棋子編號 + 16） */
  layout: number[];
  side: 0 | 1;
  quiet: number;
}

export interface GameRecord {
  mode: "human" | "ai" | "local";
  firstSeat: 0 | 1;
  /** 人機模式為電腦的思考時間；電腦對戰為 A 的 */
  timeA: number;
  timeB: number;
  models: EngineModels;
  seed: number;
  /** 舊棋譜未指定時採用原版競賽規則 */
  freeChase?: boolean;
  position?: Position;
  /** 著法，編碼 from | to << 5（與引擎 legal_moves 相同） */
  moves: number[];
}

const LOCAL = 1, FREE = 2, TCGA = 4, CUSTOM = 8;
// 32 次翻子、至多 31 次吃子，每次重設計數，最後再計一次判和。
const MAX_PLIES = (32 + 31 + 1) * 60;

export function validPosition(position: Position, freeChase = false): boolean {
  const { layout, side, quiet } = position;
  if (!Array.isArray(layout) || layout.length !== 32 || (side !== 0 && side !== 1)) return false;
  if (!Number.isInteger(quiet) || quiet < 0 || quiet >= (freeChase ? 50 : 60)) return false;
  const inventory = INVENTORY.slice();
  let colors = 0;
  for (const p of layout) {
    if (p === 15) continue;
    if (!Number.isInteger(p) || p < 0 || p === 14 || p > 29) return false;
    const piece = p & 15;
    if (--inventory[piece] < 0) return false;
    colors |= piece < 7 ? 1 : 2;
  }
  return colors === 3;
}

const timeIndex = (ms: number) => {
  const i = THINK_TIMES.indexOf(ms as (typeof THINK_TIMES)[number]);
  return i < 0 ? 1 : i;
};

export function encodeRecord(r: GameRecord): string {
  if (r.moves.length > MAX_PLIES) throw new Error("棋譜過長");
  if (r.position && !validPosition(r.position, r.freeChase)) throw new Error("殘局設定無效");
  const options = (r.mode === "local" ? LOCAL : 0)
    | (r.freeChase === undefined ? 0 : r.freeChase ? FREE : TCGA)
    | (r.position ? CUSTOM : 0);
  const bytes = [
    options ? 2 : 1,
    (r.mode === "ai" ? 1 : 0) | (r.firstSeat << 1) | (timeIndex(r.timeA) << 2) | (timeIndex(r.timeB) << 4)
      | (r.models[0] === "lightning" ? 64 : 0) | (r.models[1] === "lightning" ? 128 : 0),
    r.seed & 255,
    (r.seed >>> 8) & 255,
    (r.seed >>> 16) & 255,
    (r.seed >>> 24) & 255,
  ];
  if (options) bytes.push(options, r.moves.length & 255, r.moves.length >>> 8);
  if (r.position) bytes.push(r.position.side, r.position.quiet, ...r.position.layout);
  let acc = 0;
  let bits = 0;
  for (const m of r.moves) {
    if (!Number.isInteger(m) || m < 0 || m > 1023) throw new Error("棋步編碼無效");
    acc = (acc << 10) | ((m & 31) << 5) | ((m >> 5) & 31);
    bits += 10;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 255);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) bytes.push((acc << (8 - bits)) & 255);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 解不開時回傳 null（格式錯誤或版本不符）；著法是否合法由引擎重播時檢查 */
export function decodeRecord(code: string): GameRecord | null {
  if (typeof code !== "string" || code.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(code)) return null;
  let bin: string;
  try {
    bin = atob(code.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const bytes = Array.from(bin, (c) => c.charCodeAt(0));
  if (bytes.length < 6 || (bytes[0] !== 1 && bytes[0] !== 2)) return null;
  const flags = bytes[1];
  const seed = (bytes[2] | (bytes[3] << 8) | (bytes[4] << 16) | (bytes[5] << 24)) >>> 0;
  let offset = 6;
  let mode: GameRecord["mode"] = flags & 1 ? "ai" : "human";
  const extra: Pick<GameRecord, "position" | "freeChase"> = {};
  if (bytes[0] === 2) {
    if (bytes.length < 9) return null;
    const options = bytes[6];
    if (!options || options & ~(LOCAL | FREE | TCGA | CUSTOM)) return null;
    if ((options & FREE) && (options & TCGA)) return null;
    if (options & (FREE | TCGA)) extra.freeChase = Boolean(options & FREE);
    if (options & LOCAL) {
      if (mode === "ai") return null;
      mode = "local";
    }
    offset = 9;
    if (options & CUSTOM) {
      const side = bytes[offset];
      if (side !== 0 && side !== 1) return null;
      extra.position = { side, quiet: bytes[offset + 1], layout: bytes.slice(offset + 2, offset + 34) };
      if (!validPosition(extra.position, extra.freeChase)) return null;
      offset += 34;
    }
    const count = bytes[7] | (bytes[8] << 8);
    if (bytes.length !== offset + Math.ceil(count * 10 / 8)) return null;
  }
  if (bytes.length - offset > Math.ceil(MAX_PLIES * 10 / 8)) return null;
  const moves: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes.slice(offset)) {
    acc = (acc << 8) | b;
    bits += 8;
    if (bits >= 10) {
      bits -= 10;
      const v = (acc >> bits) & 1023;
      moves.push((v >> 5) | ((v & 31) << 5));
      acc &= (1 << bits) - 1;
    }
  }
  if (bits >= 8 || acc !== 0) return null;
  return {
    mode,
    ...extra,
    firstSeat: ((flags >> 1) & 1) as 0 | 1,
    timeA: THINK_TIMES[(flags >> 2) & 3],
    timeB: THINK_TIMES[(flags >> 4) & 3],
    models: [flags & 64 ? "lightning" : "light", flags & 128 ? "lightning" : "light"],
    seed,
    moves,
  };
}

export function recordUrl(r: GameRecord): string {
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("r", encodeRecord(r));
  return url.toString();
}
