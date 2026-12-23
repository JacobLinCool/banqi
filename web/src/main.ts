import "./style.css";
import { Sound } from "./audio";
import { Engine } from "./engine";
import { openEditor } from "./editor";
import { loadDialog, saveDialog } from "./saves";
import { decodeRecord, type GameRecord, recordUrl, THINK_TIMES } from "./replay";
import { type Coord, type NewGameOptions, registerWebMcp } from "./webmcp";
import {
  type Analysis,
  COLOR_NAMES,
  colorOf,
  EMPTY,
  ENGINE_NAMES,
  type EngineModel,
  type EngineModels,
  FACE_DOWN,
  type HistoryEntry,
  isEngineModel,
  notate,
  notateMove,
  PIECE_CHARS,
  type Snapshot,
  square,
  winProb,
} from "./shared";

// ───────────────────────── settings ─────────────────────────

type Mode = GameRecord["mode"];
/** 人機模式："human" 玩家先、"ai" 電腦先；電腦對戰模式："human" A 先、"ai" B 先 */
type First = "human" | "ai" | "random";
interface Settings {
  mode: Mode;
  first: First;
  freeChase: boolean;
  time: number;
  timeA: number;
  timeB: number;
  model: EngineModel;
  modelA: EngineModel;
  modelB: EngineModel;
  variety: number;
  auto: boolean;
  sound: boolean;
  music: boolean;
  volume: number;
}
const SETTINGS_KEY = "cdc-settings";
const settings: Settings = {
  mode: "human",
  first: "human",
  freeChase: false,
  time: 2000,
  timeA: 2000,
  timeB: 2000,
  model: "light",
  modelA: "light",
  modelB: "lightning",
  variety: 0.5,
  auto: false,
  sound: true,
  music: true,
  volume: 0.8,
};
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
  for (const key of ["model", "modelA", "modelB"] as const)
    if (saved[key] !== undefined && !isEngineModel(saved[key])) delete saved[key];
  Object.assign(settings, saved);
} catch {
  /* storage unavailable */
}
const saveSettings = () => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
};

// ───────────────────────── state ─────────────────────────

// 座位：0 = 下方（人機模式的玩家／電腦對戰的 A），1 = 上方（電腦／B）
type Seat = 0 | 1;

let engine: Engine;
let pendingLoad = 0;
let inDialog = false;
let autoRestartPending = false;
let game = 0; // generation counter; stale replies are dropped
let state: Snapshot | null = null;
let mode: Mode = settings.mode; // 本局的模式（設定改變時立即開新局）
let models: EngineModels = [settings.model, settings.model]; // 本局固定的搜尋模型
let firstSeat: Seat = 0;
let thinking = false;
let busy = false; // a human move is in flight
let paused = false; // 電腦對戰暫停
let selected: number | null = null;
let analysis: { data: Analysis; before: number[]; seat: Seat } | null = null;
let error = "";
const score = { a: 0, b: 0, draw: 0 }; // 電腦對戰戰績（以座位計）
let seed = 0; // 本局的發牌種子（分享用）
let position: GameRecord["position"];
let freeChase = false; // 本局固定，讀取舊棋譜時採原版競賽判和

/** 回放中的棋局：full 是整局的著法紀錄，ply 是目前停在第幾步 */
interface Replay {
  record: GameRecord;
  full: HistoryEntry[];
  final: Snapshot;
  ply: number;
  playing: boolean;
  timer: number;
  returnTo?: GameRecord;
}
let replay: Replay | null = null;
const SPEEDS = [0.5, 1, 2, 4];
let speed = 1;

const sound = new Sound();
sound.enabled = settings.sound;
sound.music = settings.music;
sound.volume = settings.volume;

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T;

const boardEl = $("#board");
const barAi = $("#bar-ai");
const barMe = $("#bar-me");
const bars = [barMe, barAi] as const;
const statusEl = $("#status");
const overDialog = $<HTMLDialogElement>("#over");

const seatOfPly = (ply: number) => ((ply + firstSeat) % 2) as Seat;
const isHumanPly = (ply: number) => mode === "local" || (mode === "human" && seatOfPly(ply) === 0);

/** 座位名稱（回放時人機對弈的玩家不稱「你」） */
const seatName = (seat: Seat) => {
  if (mode === "local") return seat ? "玩家二" : "玩家一";
  if (mode === "ai") return seat ? "電腦 B" : "電腦 A";
  return seat ? "電腦" : replay ? "玩家" : "你";
};
const seatModel = (seat: Seat): EngineModel | null =>
  mode === "ai" ? models[seat] : mode === "human" && seat === 1 ? models[0] : null;

function seatColor(s: Snapshot, seat: Seat): number | null {
  if (!s.assigned) return null;
  // 自訂局面不必先翻子，第一步也可能是移動或吃子。
  return seat === seatOfPly(s.ply) ? s.side : 1 - s.side;
}

const humanColor = (s: Snapshot) => mode === "local" ? seatColor(s, seatOfPly(s.ply)) :
  mode === "human" ? seatColor(s, 0) : null;

/** 該座位的思考時間 */
const seatTime = (seat: Seat) => (mode === "ai" ? (seat ? settings.timeB : settings.timeA) : settings.time);

const decode = (m: number) => ({ from: m & 31, to: (m >> 5) & 31 });

/** 依欄位（a–h）決定左右聲像 */
const panOf = (sq: number) => (((sq % 8) - 3.5) / 3.5) * 0.7;

// ───────────────────────── rendering helpers ─────────────────────────

function pieceEl(p: number, extra = ""): HTMLElement {
  const el = document.createElement("span");
  if (p === FACE_DOWN) el.className = `piece back ${extra}`;
  else {
    el.className = `piece ${colorOf(p) ? "black" : "red"} ${extra}`;
    el.textContent = PIECE_CHARS[p];
  }
  return el;
}

const cellEls: HTMLButtonElement[] = [];
for (let row = 3; row >= 0; row--) {
  for (let col = 0; col < 8; col++) {
    const i = row * 8 + col;
    const b = document.createElement("button");
    b.className = "cell";
    b.type = "button";
    b.setAttribute("role", "gridcell");
    b.addEventListener("click", () => onCell(i));
    if (col === 0) b.dataset.rank = String(row + 1);
    if (row === 0) b.dataset.file = "abcdefgh"[col];
    cellEls[i] = b;
    boardEl.append(b);
  }
}

function describe(p: number) {
  if (p === FACE_DOWN) return "蓋棋";
  if (p === EMPTY) return "空";
  return COLOR_NAMES[colorOf(p)] + PIECE_CHARS[p];
}

// ───────────────────────── render ─────────────────────────

function render(animate = false) {
  const s = state;
  if (!s) return;
  const hc = humanColor(s);
  const myTurn = !replay && s.outcome === -1 && isHumanPly(s.ply) && !thinking;
  const moves = s.legal.map(decode);
  const targets = new Map<number, boolean>(); // to → isCapture
  if (selected !== null && myTurn)
    for (const m of moves) if (m.from === selected && m.to !== m.from) targets.set(m.to, s.cells[m.to] < FACE_DOWN);

  const last = s.history.at(-1);
  const lastByAi = last !== undefined && !isHumanPly(s.ply - 1);
  const toMove = seatOfPly(s.ply);

  for (let i = 0; i < 32; i++) {
    const b = cellEls[i];
    const p = s.cells[i];
    b.replaceChildren();
    if (p !== EMPTY) b.append(pieceEl(p, i === selected ? "selected" : ""));
    if (targets.get(i) === false) b.append(Object.assign(document.createElement("span"), { className: "hint" }));
    const actionable =
      myTurn && (targets.has(i) || moves.some((m) => m.from === i) || (hc !== null && p < FACE_DOWN && colorOf(p) === hc));
    b.classList.toggle("actionable", actionable);
    b.classList.toggle("dest", targets.get(i) === false);
    b.classList.toggle("capture", targets.get(i) === true);
    b.classList.toggle("last-from", !!last && !last.flip && last.from === i);
    b.classList.toggle("last-to", !!last && last.to === i);
    b.classList.toggle("by-ai", lastByAi);
    b.setAttribute("aria-label", `${square(i)} ${describe(p)}`);
  }
  if (animate && last) animateMove(last);

  // player bars
  for (const seat of [0, 1] as Seat[]) {
    const bar = bars[seat];
    const active = s.outcome === -1 && toMove === seat;
    setBar(bar, seat, seatColor(s, seat), s, seat === 0 && mode === "human" ? myTurn : active && !(paused && !thinking));
    $("[data-role=thinking]", bar).hidden = !(thinking && active);
    bar.classList.toggle("is-thinking", thinking && active);
  }

  // status line
  statusEl.textContent = error || statusText(s, hc);
  statusEl.classList.toggle("error", !!error);

  // side panels
  renderInfo(s);
  renderLog(s);
  renderAnalysis(s);
  renderControls(s);
  renderReplay(s);
}

function renderControls(s: Snapshot) {
  ($("#btn-undo") as HTMLButtonElement).disabled = thinking || undoTarget(s) === null;
  $("#btn-retry").hidden = !position || !!replay;
  $<HTMLButtonElement>("#btn-retry").disabled = s.ply === 0;
  $<HTMLButtonElement>("#btn-replay").disabled = s.ply === 0;
  const pause = $<HTMLButtonElement>("#btn-pause");
  pause.textContent = paused ? "繼續" : "暫停";
  pause.disabled = s.outcome !== -1;
  const total = score.a + score.b + score.draw;
  // A 的得分率（和棋算半分）
  const rate = total ? `${(((score.a + score.draw / 2) / total) * 100).toFixed(0)}%` : "—";
  $("#score").innerHTML = `
    <div><dt>A 勝</dt><dd>${score.a}</dd></div>
    <div><dt>B 勝</dt><dd>${score.b}</dd></div>
    <div><dt>和</dt><dd>${score.draw}</dd></div>
    <div><dt>A 得分率</dt><dd>${rate}</dd></div>`;
}

function setBar(bar: HTMLElement, seat: Seat, color: number | null, s: Snapshot, toMove: boolean) {
  const human = mode === "human" && seat === 0 && !replay;
  const avatar = $("[data-role=avatar]", bar);
  avatar.textContent = mode === "local" ? (seat ? "2" : "1") : mode === "ai" ? (seat ? "B" : "A") : seat ? "機" : "人";
  avatar.classList.toggle("me", seat === 0);
  $("[data-role=name]", bar).textContent = seatName(seat);
  const model = seatModel(seat);
  const modelLabel = $("[data-role=model]", bar);
  modelLabel.textContent = model ? ENGINE_NAMES[model] : "";
  modelLabel.hidden = model === null;
  const tag = $("[data-role=color]", bar);
  tag.textContent = color === null ? "未定" : `${human ? "你是" : "執"}${COLOR_NAMES[color]}`;
  tag.className = `tag ${color === null ? "" : color ? "black" : "red"}`;
  bar.classList.toggle("to-move", toMove);
  const caps = $("[data-role=caps]", bar);
  caps.replaceChildren();
  if (color === null) return;
  // pieces this player has taken = captured pieces of the opposite colour
  const base = (1 - color) * 7;
  let total = 0;
  for (let p = base; p < base + 7; p++) {
    const count = s.captured[p];
    if (!count) continue;
    total += count;
    const group = document.createElement("span");
    group.className = "capture-group";
    group.title = `${describe(p)} ${count} 枚`;
    group.append(pieceEl(p, "mini"));
    if (count > 1) group.append(Object.assign(document.createElement("small"), { textContent: `×${count}` }));
    caps.append(group);
  }
  caps.dataset.label = `已吃 ${total}`;
}

function statusText(s: Snapshot, hc: number | null): string {
  if (replay) {
    if (s.outcome !== -1) return s.outcome === 2 ? "和局" : `${winnerLabel(s)}獲勝`;
    const last = s.history.at(-1);
    if (!last) return "開局：按播放或 → 開始回放";
    return `第 ${s.ply} 步　${seatName(seatOfPly(s.ply - 1))}　${notate(last)}`;
  }
  if (mode === "local") {
    if (s.outcome !== -1) return s.outcome === 2 ? "和局" : `${winnerLabel(s)}獲勝`;
    const who = seatName(seatOfPly(s.ply));
    if (!s.assigned) return `${who}先手，翻開任一棋子決定顏色`;
    return `輪到${who}（${COLOR_NAMES[s.side]}）${selected === null ? "" : "，請選擇落點"}`;
  }
  if (mode === "ai") {
    if (s.outcome !== -1) return s.outcome === 2 ? "和局" : `${winnerLabel(s)}獲勝`;
    const seat = seatOfPly(s.ply);
    const c = seatColor(s, seat);
    const who = `${seatName(seat)}${c === null ? " " : `（${COLOR_NAMES[c]}）`}`;
    if (thinking) return `${who}思考中…${paused ? "（這步走完後暫停）" : ""}`;
    return paused ? `已暫停，輪到${who}` : `輪到${who}`;
  }
  if (s.outcome !== -1) return s.outcome === 2 ? "和局" : s.outcome === hc ? "你贏了！" : "電腦獲勝";
  if (thinking) return "電腦思考中…";
  if (!isHumanPly(s.ply)) return "輪到電腦";
  if (hc === null) return "輪到你：翻開任一棋子，翻出的顏色就是你的";
  return selected !== null ? "選擇要走到的位置" : `輪到你（${COLOR_NAMES[hc]}）`;
}

function renderInfo(s: Snapshot) {
  const pct = Math.min(100, (s.nocap / Math.max(1, s.drawPlies)) * 100);
  const bar = $("#nocap-bar");
  bar.style.width = `${pct}%`;
  bar.classList.toggle("warn", pct >= 75);
  $("#nocap-text").textContent = `${s.nocap} / ${s.drawPlies} 步（達上限判和）`;

  const pool = $("#pool");
  pool.replaceChildren();
  for (let p = 0; p < 14; p++) {
    const item = document.createElement("span");
    item.className = "pool-item" + (s.pool[p] ? "" : " empty");
    item.append(pieceEl(p, "mini"), Object.assign(document.createElement("b"), { textContent: `×${s.pool[p]}` }));
    pool.append(item);
  }
}

function renderLog(s: Snapshot) {
  const log = $("#log");
  log.replaceChildren();
  // 回放時列出整局，目前這步高亮、之後的淡化
  const moves = replay ? replay.full : s.history;
  if (!moves.length) log.innerHTML = `<li class="muted empty">尚未開始</li>`;
  const first = position?.side ?? (moves.length ? colorOf(moves[0].info) : 0);
  let current: HTMLElement | null = null;
  moves.forEach((h: HistoryEntry, i) => {
    const mover = i % 2 === 0 ? first : 1 - first; // colours alternate from the first flip
    const li = document.createElement("li");
    li.innerHTML = `<span class="n">${i + 1}</span><span class="dot ${mover ? "black" : "red"}"></span><span class="who">${
      mode === "ai" ? (seatOfPly(i) ? "B" : "A") : mode === "local" ? (seatOfPly(i) ? "P2" : "P1") : seatName(seatOfPly(i))
    }</span><span class="mv"></span>`;
    $(".mv", li).textContent = notate(h);
    if (replay) {
      if (i === s.ply - 1) current = li;
      li.classList.toggle("current", i === s.ply - 1);
      li.classList.toggle("future", i >= s.ply);
      li.addEventListener("click", () => {
        setPlaying(false);
        void seek(i + 1);
      });
    }
    log.append(li);
  });
  if (!replay) log.scrollTop = log.scrollHeight;
  else if (current) {
    const top = (current as HTMLElement).getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop;
    log.scrollTop = top - log.clientHeight / 2;
  } else log.scrollTop = 0;
}

function renderAnalysis(s: Snapshot) {
  const root = $("#analysis");
  if (replay) {
    root.innerHTML = `<p class="muted">回放中不顯示電腦分析；可以從任一步「接手對弈」，讓電腦繼續思考。</p>`;
    return;
  }
  if (!analysis) {
    root.innerHTML = `<p class="muted">${thinking ? "電腦思考中…" : "電腦走棋後，這裡會顯示評估與搜尋資訊。"}</p>`;
    return;
  }
  const { data: a, before, seat } = analysis;
  // 評分以走這步的電腦為視角
  const me = seatName(seat);
  const sp = mode === "ai" ? " " : ""; // 「電腦 A」後接中文時補空格
  const opp = seatName((1 - seat) as Seat);
  const c = seatColor(s, seat);
  const p = winProb(a.score);
  const aiC = c === null ? "neutral" : c ? "black" : "red";
  const oppC = c === null ? "neutral" : c ? "red" : "black";
  const abs = Math.abs(a.score);
  const mate = abs >= 19000;
  // 29000 以上為搜尋找到的殺棋；19000–21000 為殘局資料庫的完美解
  const scoreText = mate
    ? abs >= 29000
      ? a.score > 0 ? `${me}${sp}將勝` : `${me}${sp}將敗`
      : a.score > 0 ? `殘局庫：${me}${sp}必勝` : `殘局庫：${me}${sp}必敗`
    : (a.score > 0 ? "+" : "") + (a.score / 100).toFixed(2);
  const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n));
  const nps = a.timeMs > 0 ? fmt(Math.round((a.nodes / a.timeMs) * 1000)) : "—";
  const maxW = Math.max(...a.experts.map((e) => e.weight), 1e-9);

  root.innerHTML = `
    <p class="analysis-model muted">${me} · ${ENGINE_NAMES[a.model]}</p>
    <div class="eval">
      <div class="eval-head"><span>${me}${sp}勝率 <b>${(p * 100).toFixed(0)}%</b></span><span class="muted">評分 ${scoreText}</span></div>
      <div class="eval-bar"><span class="${aiC}" style="width:${p * 100}%"></span><span class="${oppC}"></span></div>
      <div class="eval-legend muted"><span>${me}</span><span>${opp}</span></div>
    </div>
    <dl class="stats">
      <div><dt>深度</dt><dd>${a.depth}</dd></div>
      <div><dt>節點</dt><dd>${fmt(a.nodes)}</dd></div>
      <div><dt>時間</dt><dd>${(a.timeMs / 1000).toFixed(2)}s</dd></div>
      <div><dt>速度</dt><dd>${nps}/s</dd></div>
    </dl>
    <h3>主要變化</h3>
    <div class="pv"></div>
    <h3>候選著法</h3>
    <table class="cands"><tbody></tbody></table>
    <h3>專家權重 <small class="muted">（MoE 閘控）</small></h3>
    <div class="experts"></div>`;

  const pv = $(".pv", root);
  a.pv.forEach((m, i) => pv.append(Object.assign(document.createElement("span"), { textContent: notateMove(m, i === 0 ? before : undefined) })));
  if (!a.pv.length) pv.innerHTML = `<span class="muted">—</span>`;

  const tbody = $(".cands tbody", root);
  const cands = a.candidates.length ? a.candidates : [{ move: a.move, score: a.score }];
  for (const c of cands) {
    const tr = document.createElement("tr");
    const chosen = c.move.from === a.move.from && c.move.to === a.move.to;
    tr.className = chosen ? "chosen" : "";
    tr.innerHTML = `<td></td><td class="num"></td><td class="num muted"></td>`;
    tr.cells[0].textContent = notateMove(c.move, before) + (chosen ? " ✓" : "");
    tr.cells[1].textContent = (c.score > 0 ? "+" : "") + c.score;
    tr.cells[2].textContent = `${(winProb(c.score) * 100).toFixed(0)}%`;
    tbody.append(tr);
  }

  const ex = $(".experts", root);
  for (const e of a.experts) {
    const row = document.createElement("div");
    row.className = "expert";
    row.innerHTML = `<span class="name"></span><span class="track"><span style="width:${(e.weight / maxW) * 100}%"></span></span><span class="num">${(
      e.weight * 100
    ).toFixed(1)}%</span>`;
    $(".name", row).textContent = e.name;
    ex.append(row);
  }
}

// ───────────────────────── animation ─────────────────────────

function animateMove(h: HistoryEntry) {
  const toEl = cellEls[h.to];
  const piece = toEl.querySelector(".piece") as HTMLElement | null;
  if (!piece || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (h.flip) {
    piece.animate(
      [
        { transform: "perspective(400px) rotateY(90deg) scale(1.15)", filter: "brightness(1.4)" },
        { transform: "perspective(400px) rotateY(0) scale(1)", filter: "none" },
      ],
      { duration: 320, easing: "cubic-bezier(.2,.8,.3,1.2)" },
    );
    return;
  }
  const a = cellEls[h.from].getBoundingClientRect();
  const b = toEl.getBoundingClientRect();
  if (h.info < FACE_DOWN) {
    const ghost = pieceEl(h.info, "ghost");
    toEl.prepend(ghost);
    ghost.animate([{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.35)" }], {
      duration: 380,
      delay: 140,
      easing: "ease-out",
      fill: "forwards",
    }).onfinish = () => ghost.remove();
  }
  piece.animate(
    [
      { transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(1.08)`, zIndex: 3 },
      { transform: "translate(0,0) scale(1)", zIndex: 3 },
    ],
    { duration: 240, easing: "cubic-bezier(.3,.7,.3,1)" },
  );
}

// ───────────────────────── game flow ─────────────────────────

function apply(next: Snapshot, animate: boolean) {
  const prev = state;
  const ended = prev?.outcome === -1 && next.outcome !== -1;
  state = next;
  if (ended && mode === "ai" && !replay) {
    if (next.outcome === 2) score.draw++;
    else if (next.outcome === seatColor(next, 0)) score.a++;
    else score.b++;
  }
  render(animate);
  if (animate && prev && next.ply === prev.ply + 1) moveSound(next);
  if (next.outcome === -1) return;
  if (ended) endSound(next);
  if (replay) return;
  if (mode === "ai" && settings.auto && ended) {
    const gen = game;
    setTimeout(() => {
      if (gen !== game || !settings.auto || paused) return;
      if (inDialog) autoRestartPending = true;
      else void newGame();
    }, 2500);
  } else {
    const gen = game;
    setTimeout(() => gen === game && showOver(next), 550);
  }
}

function moveSound(s: Snapshot) {
  const last = s.history.at(-1);
  if (!last) return;
  const pan = panOf(last.to);
  if (last.flip) sound.flip(pan);
  else if (last.info < FACE_DOWN) sound.capture(pan);
  else sound.move(pan);
}

function endSound(s: Snapshot) {
  if (s.outcome === 2) sound.end("draw");
  else if (mode === "human" && !replay) sound.end(s.outcome === humanColor(s) ? "win" : "lose");
  else sound.end("win");
}

/** 結束目前的對局或回放、重設引擎；回傳新的世代編號 */
function reset(next: Engine): number {
  engine?.terminate(); // aborts any running search
  engine = next;
  state = null;
  inDialog = false;
  autoRestartPending = false;
  stopReplay();
  thinking = busy = paused = false;
  selected = null;
  analysis = null;
  error = "";
  stopProgress();
  if (overDialog.open) overDialog.close("");
  return ++game;
}

function opening(mode: Mode = settings.mode): GameRecord {
  return {
    mode, seed: crypto.getRandomValues(new Uint32Array(1))[0], moves: [],
    firstSeat: settings.first === "random" ? Math.random() < 0.5 ? 0 : 1 : settings.first === "human" ? 0 : 1,
    models: mode === "ai" ? [settings.modelA, settings.modelB] : [settings.model, settings.model],
    timeA: mode === "ai" ? settings.timeA : settings.time, timeB: settings.timeB,
    freeChase: settings.freeChase,
  };
}

/** 僅在棋譜通過引擎逐步驗證後才換掉原先的對局。 */
async function loadRecord(record: GameRecord) {
  const seq = ++pendingLoad;
  const next = new Engine();
  let s: Snapshot;
  try {
    s = (await next.call({ type: "load", ...record })).state;
  } catch (e) {
    next.terminate();
    if (seq !== pendingLoad) return;
    const message = `無法載入棋局：${(e as Error).message}`;
    toast(message);
    if (!state) {
      statusEl.textContent = message;
      statusEl.classList.add("error");
    }
    closePanel();
    return;
  }
  if (seq !== pendingLoad) {
    next.terminate();
    return;
  }
  reset(next);
  ({mode, models, firstSeat, seed, position} = record);
  freeChase = !!record.freeChase;
  return s;
}

function restoreSettings(record: GameRecord) {
  settings.mode = mode;
  settings.freeChase = freeChase;
  if (mode === "ai") {
    if (settings.modelA !== models[0] || settings.modelB !== models[1]) score.a = score.b = score.draw = 0;
    [settings.modelA, settings.modelB] = models;
    settings.timeA = record.timeA;
    settings.timeB = record.timeB;
  } else if (mode === "human") {
    settings.model = models[0];
    settings.time = record.timeA;
  }
  for (const key of ["mode", "model", "modelA", "modelB", "time", "timeA", "timeB"] as const)
    syncRadio(key, String(settings[key]));
  syncRadio("draw", freeChase ? "free" : "tcga");
  relabelFirst();
  saveSettings();
}

async function newGame(from?: GameRecord) {
  const record = from ?? opening();
  const s = await loadRecord(record);
  if (!s) return;
  if (location.search) history.replaceState(null, "", location.pathname);
  if (from) restoreSettings(from);
  paused = !!from && mode === "ai";
  document.body.dataset.mode = mode;
  const title = { human: "與電腦對弈", local: "雙人對戰", ai: "電腦對戰" }[mode];
  $("#subtitle").textContent = position ? `${title} · 殘局` : title;
  apply(s, false);
  if (!from) sound.shuffle();
  maybeAiMove();
}

// ───────────────────────── replay ─────────────────────────

function stopReplay() {
  if (replay) clearTimeout(replay.timer);
  replay = null;
}

/** 棋譜無效時保留原本的棋局或回放。 */
async function startReplay(record: GameRecord, autoplay: boolean) {
  const returnTo = replay?.returnTo ?? currentRecord() ?? undefined;
  const final = await loadRecord(record);
  if (!final) {
    if (!state && !engine) void newGame();
    return false;
  }
  document.body.dataset.mode = "replay";
  $("#subtitle").textContent = "棋局回放";
  const r = replay = { record, full: final.history, final, ply: 0, playing: false, timer: 0, returnTo };
  history.replaceState(null, "", recordUrl(record));
  await seek(0);
  if (replay !== r) return false;
  if (autoplay && record.moves.length) setPlaying(true);
  return true;
}

let seekSeq = 0;
/** 跳到第 k 步（前進一步時有動畫與音效） */
async function seek(k: number) {
  const r = replay;
  if (!r) return;
  k = Math.max(0, Math.min(r.record.moves.length, k));
  const step = state !== null && k === r.ply + 1;
  r.ply = k;
  const seq = ++seekSeq;
  const gen = game;
  let s: Snapshot;
  try {
    s = (await engine.call({ type: "load", ...r.record, moves: r.record.moves.slice(0, k) })).state;
  } catch (e) {
    if (gen === game && seq === seekSeq) {
      setPlaying(false);
      toast((e as Error).message);
    }
    return;
  }
  if (gen !== game || seq !== seekSeq || replay !== r) return;
  if (k === r.record.moves.length) {
    clearTimeout(r.timer);
    r.playing = false;
  }
  apply(s, step);
}

function setPlaying(on: boolean) {
  const r = replay;
  if (!r) return;
  clearTimeout(r.timer);
  r.playing = on && r.record.moves.length > 0;
  if (r.playing) {
    if (r.ply >= r.record.moves.length) void seek(0);
    const tick = () => {
      if (!replay?.playing || replay !== r) return;
      if (r.ply >= r.record.moves.length) return setPlaying(false);
      void seek(r.ply + 1);
      r.timer = window.setTimeout(tick, 900 / speed);
    };
    r.timer = window.setTimeout(tick, 900 / speed);
  }
  if (state) render();
}

function renderReplay(s: Snapshot) {
  const r = replay;
  if (!r) return;
  const n = r.record.moves.length;
  const seekEl = $<HTMLInputElement>("#rp-seek");
  seekEl.max = String(n);
  seekEl.value = String(r.ply);
  ($("#rp-first") as HTMLButtonElement).disabled = ($("#rp-prev") as HTMLButtonElement).disabled = r.ply === 0;
  ($("#rp-last") as HTMLButtonElement).disabled = ($("#rp-next") as HTMLButtonElement).disabled = r.ply >= n;
  const play = $<HTMLButtonElement>("#rp-play");
  play.classList.toggle("playing", r.playing);
  play.setAttribute("aria-label", r.playing ? "暫停" : "播放");
  play.disabled = n === 0;
  $("#rp-speed").textContent = `${speed}×`;
  ($("#rp-takeover") as HTMLButtonElement).disabled = s.outcome !== -1;
  const t = (ms: number) => `${ms / 1000}s`;
  const who = r.record.mode === "ai"
    ? `電腦對戰（A ${ENGINE_NAMES[models[0]]} ${t(r.record.timeA)}・B ${ENGINE_NAMES[models[1]]} ${t(r.record.timeB)}）`
    : mode === "local" ? "雙人對戰" : `人機對弈（${ENGINE_NAMES[models[0]]} ${t(r.record.timeA)}）`;
  const o = r.final.outcome;
  const result = o === -1 ? "未下完" : o === 2 ? "和局" : `${COLOR_NAMES[o]}方勝`;
  $("#replay-meta").textContent = `${who}・第 ${r.ply} / ${n} 步・${result}`;
}

// ───────────────────────── share ─────────────────────────

function currentRecord(): GameRecord | null {
  if (replay) return replay.record;
  if (!state) return null;
  return {
    position,
    freeChase,
    mode,
    firstSeat,
    timeA: mode === "ai" ? settings.timeA : settings.time,
    timeB: settings.timeB,
    models,
    seed,
    moves: state.history.map((h) => h.from | (h.to << 5)),
  };
}

async function share() {
  const r = currentRecord();
  if (!r) return toast("還沒有任何著法可以分享");
  const url = recordUrl(r);
  // 手機用系統分享面板，桌機直接複製
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try {
      await navigator.share({ title: "台灣暗棋棋局", text: `一盤 ${r.moves.length} 步的暗棋`, url });
      return;
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast("已複製回放連結");
  } catch {
    prompt("複製這個回放連結：", url);
  }
}

let toastTimer = 0;
function toast(msg: string) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 2600);
}

async function maybeAiMove() {
  const s = state;
  if (!s || replay || inDialog || s.outcome !== -1 || isHumanPly(s.ply) || thinking || paused) return;
  const gen = game;
  const seat = seatOfPly(s.ply);
  const time = seatTime(seat);
  thinking = true;
  render();
  startProgress(seat, time);
  const started = performance.now();
  try {
    const before = s.cells;
    // 人機模式只用一顆大腦；電腦對戰時 A、B 各用一顆
    const slot = mode === "ai" ? seat : 0;
    const reply = await engine.call({ type: "think", slot, timeMs: time, variety: settings.variety });
    const wait = 450 - (performance.now() - started); // let quick moves still feel deliberate
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    while (inDialog && gen === game) await new Promise((resolve) => setTimeout(resolve, 100));
    if (gen !== game) return;
    thinking = false;
    analysis = reply.analysis ? { data: reply.analysis, before, seat } : null;
    apply(reply.state, true);
    if (mode === "ai") maybeAiMove();
  } catch (e) {
    if (gen !== game) return;
    thinking = false;
    error = `引擎錯誤：${(e as Error).message}`;
    render();
  } finally {
    if (gen === game) stopProgress();
  }
}

async function humanMove(from: number, to: number) {
  if (busy) return;
  busy = true;
  const gen = game;
  selected = null;
  try {
    const { state: s } = await engine.call({ type: "play", from, to });
    if (gen !== game) return;
    error = "";
    apply(s, true);
    maybeAiMove();
  } catch (e) {
    if (gen === game) {
      error = (e as Error).message;
      render();
    }
  } finally {
    busy = false;
  }
}

function onCell(i: number) {
  const s = state;
  if (!s || replay || inDialog || thinking || busy || s.outcome !== -1 || !isHumanPly(s.ply)) return;
  const moves = s.legal.map(decode);
  if (selected !== null && moves.some((m) => m.from === selected && m.to === i && m.to !== m.from))
    return void humanMove(selected, i);
  const p = s.cells[i];
  if (p === FACE_DOWN && moves.some((m) => m.from === i && m.to === i)) return void humanMove(i, i);
  const hc = humanColor(s);
  const own = p < FACE_DOWN && hc !== null && colorOf(p) === hc;
  if (own && selected !== i) sound.select(panOf(i));
  // 點了走不到的格子，或沒選子時點對方的子
  else if (!own && (selected !== null || p < FACE_DOWN)) sound.deny(panOf(i));
  selected = own && selected !== i ? i : null;
  render();
}

/** Ply to rewind to: the latest earlier ply on which the human was to move. */
function undoTarget(s: Snapshot): number | null {
  for (let p = s.ply - 1; p >= 0; p--) if (isHumanPly(p)) return p;
  return null;
}

async function undo() {
  const s = state;
  if (!s || replay || thinking || busy) return;
  const target = undoTarget(s);
  if (target === null) return;
  const gen = game;
  const { state: next } = await engine.call({ type: "undo", n: s.ply - target });
  if (gen !== game) return;
  selected = null;
  analysis = null;
  error = "";
  if (overDialog.open) overDialog.close();
  apply(next, false);
}

/** 電腦對戰的勝方，例如「電腦 A（紅）」 */
function winnerLabel(s: Snapshot) {
  const seat: Seat = s.outcome === seatColor(s, 0) ? 0 : 1;
  return `${seatName(seat)}（${COLOR_NAMES[s.outcome]}）`;
}

function showOver(s: Snapshot) {
  if (state !== s || document.querySelector("dialog[open]")) return;
  overDialog.returnValue = "";
  const mark = $("#over-mark");
  if (mode !== "human") {
    // 勝字以勝方顏色呈現
    mark.textContent = s.outcome === 2 ? "和" : "勝";
    mark.className = `over-mark r-${s.outcome === 2 ? "draw" : s.outcome === 0 ? "win" : "lose"}`;
    $("#over-title").textContent = s.outcome === 2 ? "和局" : `${winnerLabel(s)}獲勝`;
  } else {
    const hc = humanColor(s);
    const res = s.outcome === 2 ? "和" : s.outcome === hc ? "勝" : "負";
    mark.textContent = res;
    mark.className = `over-mark r-${res === "勝" ? "win" : res === "負" ? "lose" : "draw"}`;
    $("#over-title").textContent = res === "勝" ? "恭喜，你贏了！" : res === "負" ? "電腦獲勝" : "和局";
  }
  const count = position ? `從殘局開始共走了 ${s.ply} 步。` : `共 ${s.ply} 步。`;
  $("#over-text").textContent =
    s.outcome === 2
      ? s.reason === "repetition"
        ? `同一局面重複出現三次，依規則判和。${count}`
        : `連續 ${s.drawPlies} 步沒有吃子或翻子，依規則判和。${count}`
      : `${COLOR_NAMES[s.outcome]}方獲勝，${s.reason === "blocked" ? "對方已無子可動" : "對方的子全被吃光"}。${count}`;
  $("#over-new").textContent = position && s.ply ? "重試殘局" : "再來一局";
  overDialog.showModal();
}

// ───────────────────────── thinking progress ─────────────────────────

let progressAnim: Animation | null = null;
function startProgress(seat: Seat, ms: number) {
  const bar = $("[data-role=progress] span", bars[seat]);
  progressAnim?.cancel();
  progressAnim = bar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: ms, easing: "linear", fill: "forwards" });
}
function stopProgress() {
  progressAnim?.cancel();
  progressAnim = null;
}

// ───────────────────────── controls ─────────────────────────

function bindRadios(name: string, value: string, onChange: (v: string) => void) {
  for (const input of document.querySelectorAll<HTMLInputElement>(`input[name=${name}]`)) {
    input.checked = input.value === value;
    input.addEventListener("change", () => input.checked && onChange(input.value));
  }
}
const relabelFirst = () => {
  for (const span of document.querySelectorAll<HTMLElement>("#opt-first span"))
    span.textContent = span.dataset[settings.mode === "local" ? "labelLocal" : settings.mode === "ai" ? "labelAi" : "labelHuman"] ?? span.textContent;
};
relabelFirst();
bindRadios("mode", settings.mode, (v) => {
  settings.mode = v as Mode;
  syncRadio("draw", settings.freeChase ? "free" : "tcga");
  saveSettings();
  relabelFirst();
  void newGame();
});
bindRadios("draw", settings.freeChase ? "free" : "tcga", (v) => {
  if (state && (state.ply || position) && state.outcome === -1 && !confirm("切換和棋規則會開新局。確定要放棄目前棋局嗎？")) {
    syncRadio("draw", freeChase ? "free" : "tcga");
    return;
  }
  settings.freeChase = v === "free";
  saveSettings();
  void newGame();
});
bindRadios("first", settings.first, (v) => {
  settings.first = v as First;
  saveSettings();
});
for (const key of ["time", "timeA", "timeB"] as const)
  bindRadios(key, String(settings[key]), (v) => {
    settings[key] = Number(v);
    saveSettings();
  });
for (const key of ["model", "modelA", "modelB"] as const)
  bindRadios(key, settings[key], (v) => {
    if (!isEngineModel(v)) return;
    settings[key] = v;
    score.a = score.b = score.draw = 0;
    saveSettings();
    void newGame();
  });
const auto = $<HTMLInputElement>("#opt-auto");
auto.checked = settings.auto;
auto.addEventListener("change", () => {
  settings.auto = auto.checked;
  saveSettings();
  // 已終局時勾選就直接開下一局
  if (settings.auto && mode === "ai" && state && state.outcome !== -1 && !paused) void newGame();
});
const variety = $<HTMLInputElement>("#opt-variety");
const varietyOut = $("#variety-out");
const showVariety = () => {
  const v = settings.variety;
  varietyOut.textContent = v < 0.35 ? "穩健" : v < 1.2 ? "適中" : "多變";
};
variety.value = String(settings.variety);
showVariety();
variety.addEventListener("input", () => {
  settings.variety = Number(variety.value);
  showVariety();
  saveSettings();
});

// 開啟對話框時停在眼前的棋步，取消後再讓電腦繼續。
function openPanel() {
  if (!state || busy || inDialog) return false;
  if (replay) setPlaying(false);
  inDialog = true;
  return true;
}

function closePanel() {
  inDialog = false;
  if (autoRestartPending) {
    autoRestartPending = false;
    if (settings.auto && !paused) return void newGame();
  }
  void maybeAiMove();
}

function saveCurrent() {
  const record = currentRecord();
  if (!state || !record || !openPanel()) return;
  const current = replay ? { ...record, moves: record.moves.slice(0, state.ply) } : record;
  saveDialog(current, state.outcome !== -1, closePanel, toast);
}

$("#btn-save").addEventListener("click", saveCurrent);
$("#btn-load").addEventListener("click", () => {
  if (openPanel()) loadDialog((r, watch) => void (watch ? startReplay(r, true) : newGame(r)), closePanel);
});
$("#btn-editor").addEventListener("click", () => {
  if (!state || !openPanel()) return;
  openEditor({
    cells: state.cells, pool: state.pool, side: state.side === 1 ? 1 : 0,
    quiet: state.nocap, freeChase, onClose: closePanel,
    onStart: (initial, chase, chosen) => {
      void newGame({ ...opening(chosen), firstSeat: 0, position: initial, freeChase: chase });
    },
  });
});
$("#btn-replay").addEventListener("click", () => {
  const record = currentRecord();
  if (record) void startReplay(record, true);
});
$("#btn-new").addEventListener("click", () => void newGame());
function retryPosition() {
  const record = currentRecord();
  if (record?.position && record.moves.length) void newGame({ ...record, moves: [] });
  else void newGame();
}
$("#btn-retry").addEventListener("click", retryPosition);
const HINT_KEY = "cdc-rotate-hint-dismissed";
try {
  if (localStorage.getItem(HINT_KEY)) document.body.classList.add("hint-dismissed");
} catch {
  /* storage unavailable */
}
$("#rotate-dismiss").addEventListener("click", () => {
  document.body.classList.add("hint-dismissed");
  try {
    localStorage.setItem(HINT_KEY, "1");
  } catch {
    /* ignore */
  }
});
$("#btn-undo").addEventListener("click", () => void undo());
$("#btn-pause").addEventListener("click", () => {
  paused = !paused;
  render();
  maybeAiMove();
});
$("#btn-reset-score").addEventListener("click", () => {
  score.a = score.b = score.draw = 0;
  render();
});
overDialog.addEventListener("close", () => {
  const v = overDialog.returnValue;
  if (v === "new") retryPosition();
  else if (v === "share") void share();
  else if (v === "save") saveCurrent();
  else if (v === "replay") {
    const r = currentRecord();
    if (r) void startReplay(r, true);
  }
});
$("#btn-share").addEventListener("click", () => void share());

// 回放控制
const step = (k: number) => {
  setPlaying(false);
  void seek(k);
};
$("#rp-first").addEventListener("click", () => step(0));
$("#rp-prev").addEventListener("click", () => replay && step(replay.ply - 1));
$("#rp-next").addEventListener("click", () => replay && step(replay.ply + 1));
$("#rp-last").addEventListener("click", () => replay && step(replay.record.moves.length));
$("#rp-play").addEventListener("click", () => replay && setPlaying(!replay.playing));
$<HTMLInputElement>("#rp-seek").addEventListener("input", (e) => step(Number((e.target as HTMLInputElement).value)));
$("#rp-speed").addEventListener("click", () => {
  speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
  if (replay?.playing) setPlaying(true);
  else if (state) render();
});
$("#rp-exit").addEventListener("click", () => void newGame(replay?.returnTo));
$("#rp-takeover").addEventListener("click", () => {
  if (!replay || !state || state.outcome !== -1) return;
  const model = models[mode === "ai" ? 1 - seatOfPly(state.ply) : 0];
  const record = { ...replay.record, moves: replay.record.moves.slice(0, state.ply) };
  if (mode === "local") void newGame(record);
  else void newGame({ ...record, mode: "human", firstSeat: (state.ply % 2) as Seat, models: [model, model] });
});

// 音效設定
const soundOn = $<HTMLInputElement>("#opt-sound");
const musicOn = $<HTMLInputElement>("#opt-music");
const volume = $<HTMLInputElement>("#opt-volume");
soundOn.checked = settings.sound;
musicOn.checked = settings.music;
volume.value = String(settings.volume);
const syncVolume = () => (volume.disabled = !settings.sound && !settings.music);
syncVolume();
soundOn.addEventListener("change", () => {
  settings.sound = sound.enabled = soundOn.checked;
  syncVolume();
  saveSettings();
  sound.select();
});
musicOn.addEventListener("change", () => {
  settings.music = sound.music = musicOn.checked;
  syncVolume();
  saveSettings();
});
volume.addEventListener("input", () => {
  settings.volume = sound.volume = Number(volume.value);
  saveSettings();
});
volume.addEventListener("change", () => sound.move());

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && selected !== null) {
    selected = null;
    render();
  }
  if (!replay || document.querySelector("dialog[open]")) return;
  const tag = (e.target as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.key === "ArrowRight") step(replay.ply + 1);
  else if (e.key === "ArrowLeft") step(replay.ply - 1);
  else if (e.key === "Home") step(0);
  else if (e.key === "End") step(replay.record.moves.length);
  else if (e.key === " " && tag !== "BUTTON") setPlaying(!replay.playing);
  else return;
  e.preventDefault();
});

// ───────────────────────── WebMCP（讓 AI 助理讀取與下棋） ─────────────────────────

/** 等電腦思考、落子動作結束 */
function waitIdle(timeoutMs = 90_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const tick = () => {
      if (!thinking && !busy) return resolve();
      if (performance.now() - t0 > timeoutMs) return reject(new Error("timed out waiting for the engine"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

const moveText = (m: { from: number; to: number; flip?: boolean }, cells: number[]) =>
  m.from === m.to ? `flip ${square(m.from)}` : `${square(m.from)}${cells[m.to] < FACE_DOWN ? "x" : "-"}${square(m.to)}`;

function outcomeText(s: Snapshot): string {
  if (s.outcome === -1) return "ongoing";
  if (s.outcome === 2) return s.reason === "repetition" ? "draw (threefold repetition)" : `draw (${s.drawPlies} plies without capture or flip)`;
  const how = s.reason === "blocked" ? "opponent has no legal move" : "all opponent pieces captured";
  const who = mode === "human" && !replay ? (s.outcome === humanColor(s) ? "you win" : "computer wins") : `${seatName(s.outcome === seatColor(s, 0) ? 0 : 1)} wins`;
  return `${COLOR_NAMES[s.outcome]}（${s.outcome ? "black" : "red"}）wins — ${who}, ${how}`;
}

/** 給 AI 看的棋局描述 */
function describeState() {
  const s = state;
  if (!s) return { status: "loading" };
  const glyph = (p: number) => (p === FACE_DOWN ? "■" : p === EMPTY ? "・" : PIECE_CHARS[p]);
  const board = ["　 a 　b 　c 　d 　e 　f 　g 　h"];
  for (let r = 3; r >= 0; r--) board.push(`${r + 1} ${Array.from({ length: 8 }, (_, c) => glyph(s.cells[r * 8 + c])).join(" ")}`);
  const hidden: Record<string, number> = {};
  const captured: Record<string, number> = {};
  for (let p = 0; p < 14; p++) {
    if (s.pool[p]) hidden[PIECE_CHARS[p]] = s.pool[p];
    if (s.captured[p]) captured[PIECE_CHARS[p]] = s.captured[p];
  }
  const players = ([0, 1] as Seat[]).map((seat) => {
    const c = seatColor(s, seat);
    return { name: seatName(seat), model: seatModel(seat), color: c === null ? "not yet decided (first flip decides)" : c ? "black 黑" : "red 紅" };
  });
  const yourTurn = !replay && mode === "human" && s.outcome === -1 && isHumanPly(s.ply) && !thinking;
  const moves = s.legal.map(decode);
  return {
    mode: replay ? "replay" : mode === "human" ? "human vs computer (you are 你)" : mode === "local" ? "two local players" : "computer vs computer",
    players,
    toMove: s.outcome === -1 ? seatName(seatOfPly(s.ply)) : null,
    yourTurn,
    computerThinking: thinking,
    result: outcomeText(s),
    ply: s.ply,
    noProgressPlies: `${s.nocap} / ${s.drawPlies} (draw at the limit)`,
    board,
    legend: "red 帥仕相俥傌炮兵 (king…pawn), black 將士象車馬包卒, ■ face-down, ・ empty; rank 4 is the top row",
    legalMoves: yourTurn ? moves.map((m) => moveText(m, s.cells)) : [],
    hiddenPieces: hidden,
    capturedPieces: captured,
    history: s.history.map((h, i) => `${i + 1}. ${seatName(seatOfPly(i))}: ${notate(h)}`),
    ...(replay ? { replay: { ply: replay.ply, total: replay.record.moves.length, finalResult: replay.final.outcome === -1 ? "unfinished" : outcomeText(replay.final) } } : {}),
  };
}

const rules = () => `Taiwanese Chinese Dark Chess (台灣暗棋 / banqi), TCGA computer-games rules:
- 4×8 board, 32 pieces start face-down in random positions. On your turn either flip any face-down piece or move one of your own pieces.
- The first player to flip takes the colour of the piece they flipped.
- Every piece (including chariots and horses) moves one square orthogonally to an empty square.
- Ranks: 帥/將 > 仕/士 > 相/象 > 俥/車 > 傌/馬 > 炮/包 > 兵/卒. A piece captures an adjacent enemy of equal or lower rank.
- Exceptions: the king cannot capture pawns; pawns can capture the king; pawns cannot capture cannons.
- Cannons capture by jumping over exactly one piece (face-down pieces count as screens) any distance in a straight line, and may capture any enemy piece; they cannot capture adjacent pieces.
- Face-down pieces cannot be captured.
- You win when the opponent has no pieces left or no legal move. ${freeChase ? 50 : 60} consecutive plies without a flip or capture is a draw. ${freeChase ? "Chasing and repetition are allowed." : "Three occurrences of the same position with the same player to move also draw."}`;

function syncRadio(name: string, value: string) {
  for (const input of document.querySelectorAll<HTMLInputElement>(`input[name=${name}]`)) input.checked = input.value === value;
}

const agentApi = {
  describe: describeState,
  rules,
  async play(m: Coord) {
    if (!state) throw new Error("The game is still loading.");
    if (replay) throw new Error("A replay is being viewed. Call new_game to play (or take over from the page).");
    if (mode !== "human") throw new Error('The page is not in human-vs-computer mode. Call new_game with mode "human" to play.');
    await waitIdle();
    const s = state;
    if (s.outcome !== -1) throw new Error(`The game is over (${outcomeText(s)}). Call new_game to play again.`);
    if (!isHumanPly(s.ply)) throw new Error("It is not your turn.");
    const legal = s.legal.map(decode);
    if (!legal.some((l) => l.from === m.from && l.to === m.to))
      throw new Error(`Illegal move ${moveText(m, s.cells)}. Legal moves: ${legal.map((l) => moveText(l, s.cells)).join(", ")}`);
    const before = s.ply;
    await humanMove(m.from, m.to);
    if (!state || state.ply === before) throw new Error(error || "The move was not played.");
    await waitIdle();
    const after = state;
    return {
      yourMove: notate(after.history[before]),
      computerReply: after.history.slice(before + 1).map(notate),
      state: describeState(),
    };
  },
  async suggest(timeMs: number) {
    if (!state || replay || mode !== "human") throw new Error("Suggestions are available in a human-vs-computer game.");
    await waitIdle();
    const s = state;
    if (s.outcome !== -1 || !isHumanPly(s.ply)) throw new Error("It is not your turn.");
    const gen = game;
    const { analysis: a } = await engine.call({ type: "suggest", timeMs });
    if (gen !== game || !a) throw new Error("The game changed while thinking.");
    return {
      model: a.model,
      bestMove: moveText(a.move, s.cells),
      evaluation: `${a.score > 0 ? "+" : ""}${(a.score / 100).toFixed(2)} (pawn ≈ 1.00, from your side)`,
      winProbability: `${Math.round(winProb(a.score) * 100)}%`,
      depth: a.depth,
      principalVariation: a.pv.map((m, i) => (i === 0 ? moveText(m, s.cells) : notateMove(m))),
      alternatives: a.candidates.map((c) => ({ move: moveText(c.move, s.cells), score: c.score })),
    };
  },
  async newGame(o: NewGameOptions) {
    for (const key of ["model", "modelA", "modelB"] as const) {
      const value = o[key];
      if (value !== undefined && !isEngineModel(value)) throw new Error(`Unknown engine model: ${value}`);
    }
    for (const key of ["model", "modelA", "modelB"] as const) {
      const value = o[key];
      if (value !== undefined && value !== settings[key]) {
        settings[key] = value;
        score.a = score.b = score.draw = 0;
      }
    }
    if (o.mode) settings.mode = o.mode;
    syncRadio("draw", settings.freeChase ? "free" : "tcga");
    if (o.first) settings.first = o.first === "you" ? "human" : o.first === "engine" ? "ai" : "random";
    if (o.thinkTimeMs !== undefined) {
      const t = THINK_TIMES.reduce((a, b) => (Math.abs(b - o.thinkTimeMs!) < Math.abs(a - o.thinkTimeMs!) ? b : a));
      settings.time = settings.timeA = settings.timeB = t;
    }
    saveSettings();
    syncRadio("mode", settings.mode);
    syncRadio("first", settings.first);
    for (const k of ["time", "timeA", "timeB"] as const) syncRadio(k, String(settings[k]));
    for (const k of ["model", "modelA", "modelB"] as const) syncRadio(k, settings[k]);
    relabelFirst();
    await newGame();
    // 電腦先手時等它走完第一步
    if (mode === "human") await waitIdle();
    return describeState();
  },
  async undo() {
    if (replay || mode !== "human") throw new Error("Undo is available in a human-vs-computer game.");
    await waitIdle();
    if (!state || undoTarget(state) === null) throw new Error("Nothing to undo.");
    await undo();
    return describeState();
  },
  shareLink() {
    const r = currentRecord();
    if (!r) throw new Error("No moves have been played yet.");
    return recordUrl(r);
  },
  async openReplay(link: string) {
    let code = link.trim();
    try {
      code = new URL(code, location.href).searchParams.get("r") ?? code;
    } catch {
      /* 不是網址，當作代碼 */
    }
    const rec = decodeRecord(code);
    if (!rec) throw new Error("Invalid replay link.");
    if (!await startReplay(rec, false)) throw new Error("The replay could not be loaded.");
    return describeState();
  },
  async replayGoto(ply: number) {
    if (!replay) throw new Error("No replay is open. Call open_replay first.");
    setPlaying(false);
    await seek(ply);
    return describeState();
  },
};
registerWebMcp(agentApi);

// 網址帶有回放（?r=）時直接進入回放
const code = new URLSearchParams(location.search).get("r");
const shared = code ? decodeRecord(code) : null;
if (shared) void startReplay(shared, true);
else {
  if (code) toast("回放連結無效");
  void newGame();
}

// PWA：離線快取（file:// 與不支援的瀏覽器略過）
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      /* 註冊失敗只是少了離線支援 */
    });
  });
}
