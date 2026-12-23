import "./editor.css";
import { INVENTORY, type Position, validPosition } from "./replay";
import { COLOR_NAMES, colorOf, EMPTY, FACE_DOWN, PIECE_CHARS, square } from "./shared";

interface EditorOptions {
  cells: number[];
  pool: number[];
  side: 0 | 1;
  quiet: number;
  freeChase: boolean;
  onStart: (position: Position, freeChase: boolean, mode: "human" | "local") => void;
  onClose: () => void;
}

const HIDDEN = 16;
const blank = (): number[] => Array(32).fill(EMPTY);
const nameOf = (p: number) => COLOR_NAMES[colorOf(p)] + PIECE_CHARS[p];

// 暗子只從剩餘子池重新分配，不讀取進行中棋局的暗子位置。
function distribute(cells: number[], pieces: number[]) {
  for (let i = pieces.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pieces[i], pieces[j]] = [pieces[j], pieces[i]];
  }
  return cells.map((p) => (p === FACE_DOWN || p >= HIDDEN ? pieces.pop()! + HIDDEN : p));
}

function piece(p: number) {
  return `<span class="piece ${colorOf(p) ? "black" : "red"}">${PIECE_CHARS[p]}</span>`;
}

export function openEditor(options: EditorOptions): void {
  const dialog = document.createElement("dialog");
  dialog.className = "editor";
  dialog.setAttribute("aria-labelledby", "editor-title");
  dialog.innerHTML = `
    <header>
      <h2 id="editor-title">殘局編輯</h2>
      <button type="button" class="link" id="edit-example">範例</button>
      <button type="button" class="link" id="edit-import">帶入本局</button>
      <button type="button" class="link" id="edit-clear">清空</button>
    </header>
    <div class="editor-grid">
      <div>
        <div class="board-wrap"><div class="board" role="group" aria-label="編輯棋盤"></div></div>
        <div class="editor-tools">
          <div class="seg" role="radiogroup" aria-label="編輯工具">
            <label><input type="radio" name="edit-tool" value="face" checked><span>放明子</span></label>
            <label><input type="radio" name="edit-tool" value="back"><span>放暗子</span></label>
            <label><input type="radio" name="edit-tool" value="erase"><span>移除</span></label>
          </div>
          <button type="button" class="btn" id="edit-undo">復原</button>
        </div>
        <p class="muted" id="edit-tip" aria-live="polite"></p>
      </div>
      <div class="editor-settings">
        <div>
          <div class="editor-inventory">可用棋子 <span class="muted">數字為剩餘數量</span></div>
          <div class="editor-stock" role="group" aria-label="選擇棋子"></div>
        </div>
        <div class="seg" role="radiogroup" aria-label="對戰模式">
          <label><input type="radio" name="edit-mode" value="local" checked><span>雙人對戰</span></label>
          <label><input type="radio" name="edit-mode" value="human"><span>人機對弈</span></label>
        </div>
        <div class="seg" role="radiogroup" aria-label="先走方">
          <label><input type="radio" name="edit-side" value="0" checked><span>紅方先走</span></label>
          <label><input type="radio" name="edit-side" value="1"><span>黑方先走</span></label>
        </div>
        <label>判和規則
          <select id="edit-rule">
            <option value="tcga">台灣競賽（60 步或三次同局）</option>
            <option value="free">無限追棋（50 步）</option>
          </select>
        </label>
        <label>無進展步數
          <span><input id="edit-quiet" type="number" min="0" step="1" value="0" required> / <span id="edit-limit"></span></span>
        </label>
      </div>
    </div>
    <label class="check" hidden id="edit-shuffle">
      <input type="checkbox">開局時隨機調換暗子的位置
    </label>
    <footer>
      <p class="muted" id="edit-note" role="status"></p>
      <div class="actions">
        <button type="button" class="btn" id="edit-cancel">取消</button>
        <button type="button" class="btn primary" id="edit-start">開始對弈</button>
      </div>
    </footer>`;
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const selected = (name: string) => $<HTMLInputElement>(`input[name="edit-${name}"]:checked`).value;
  const rule = $<HTMLSelectElement>("#edit-rule");
  const quiet = $<HTMLInputElement>("#edit-quiet");
  const undo = $<HTMLButtonElement>("#edit-undo");
  const start = $<HTMLButtonElement>("#edit-start");
  rule.value = options.freeChase ? "free" : "tcga";
  let layout = blank();
  let chosen = 0;
  const history: Position[] = [];
  const position = (): Position => ({
    layout,
    side: selected("side") === "0" ? 0 : 1,
    quiet: quiet.valueAsNumber,
  });

  function replace(next: Position) {
    layout = next.layout;
    $<HTMLInputElement>(`input[name="edit-side"][value="${next.side}"]`).checked = true;
    quiet.value = Number.isInteger(next.quiet) ? String(next.quiet) : "";
    render();
  }

  function remaining(p: number) {
    return INVENTORY[p] - layout.filter((v) => (v & 15) === p).length;
  }

  function place(index: number) {
    const tool = selected("tool");
    const value = chosen + (tool === "back" ? HIDDEN : 0);
    const old = layout[index];
    const next = tool === "erase" || value === old ? EMPTY : value;
    if (next === old) return;
    if (next !== EMPTY && (old & 15) !== chosen && !remaining(chosen)) {
      $("#edit-tip").textContent = `${nameOf(chosen)}已用完。請先移除一枚，或選擇其他棋子。`;
      return;
    }
    history.push(position());
    layout = layout.slice();
    layout[index] = next;
    render();
  }

  const cells: HTMLButtonElement[] = [];
  for (let i = 0; i < 32; i++) {
    const index = 24 - Math.floor(i / 8) * 8 + i % 8;
    const cell = document.createElement("button");
    cell.className = "cell actionable";
    if (index % 8 === 0) cell.dataset.rank = square(index)[1];
    if (index < 8) cell.dataset.file = square(index)[0];
    cell.addEventListener("click", () => place(index));
    cells[index] = cell;
    $(".board").append(cell);
  }
  const stock = INVENTORY.map((_, p) => {
    const button = document.createElement("button");
    button.innerHTML = piece(p) + "<small></small>";
    button.addEventListener("click", () => {
      chosen = p;
      if (selected("tool") === "erase") $<HTMLInputElement>('[name="edit-tool"][value="face"]').checked = true;
      render();
    });
    $(".editor-stock").append(button);
    return button;
  });

  function render() {
    const erase = selected("tool") === "erase";
    layout.forEach((value, i) => {
      const p = value & 15;
      const back = value >= HIDDEN;
      cells[i].innerHTML = p === EMPTY ? "" : piece(p) + (back ? '<small>暗</small>' : "");
      cells[i].setAttribute("aria-label", square(i) + " " + (p === EMPTY ? "空格" : nameOf(p) + (back ? " 暗子" : "")));
    });
    stock.forEach((button, p) => {
      const left = remaining(p);
      button.querySelector("small")!.textContent = String(left);
      button.classList.toggle("empty", !left);
      button.setAttribute("aria-label", `${nameOf(p)}，剩餘 ${left} 枚`);
      button.setAttribute("aria-pressed", String(!erase && p === chosen));
    });
    const limit = rule.value === "free" ? 50 : 60;
    quiet.max = String(limit - 1);
    $("#edit-limit").textContent = String(limit);
    $("#edit-shuffle").hidden = layout.filter((p) => p >= HIDDEN).length < 2;
    $("#edit-tip").textContent = erase ? "點棋盤上的棋子移除。" :
      `點格子放置${nameOf(chosen)}${selected("tool") === "back" ? "（暗子）" : ""}，再點一次移除。`;
    undo.disabled = !history.length;
    start.disabled = !validPosition(position(), rule.value === "free");
    $("#edit-note").textContent = !quiet.validity.valid ? `無進展步數請填 0 到 ${limit - 1} 的整數。` :
      start.disabled ? "紅黑雙方各需至少一枚棋子。" :
      selected("mode") === "human" ? "你執先走方，未放入的棋子視為已被吃掉。" : "未放入的棋子視為已被吃掉。";
  }

  $("#edit-clear").onclick = () => {
    history.push(position());
    replace({ layout: blank(), side: 0, quiet: 0 });
  };
  $("#edit-example").onclick = () => {
    history.push(position());
    const sample = blank();
    sample[9] = 5; sample[11] = 6; sample[14] = 7;
    sample[20] = 10; sample[22] = 13; sample[2] = 0;
    replace({ layout: sample, side: 0, quiet: 0 });
  };
  $("#edit-import").onclick = () => {
    history.push(position());
    const pool = options.pool.flatMap((n, p) => Array<number>(n).fill(p));
    const imported = distribute(options.cells, pool);
    replace({ layout: imported, side: options.side, quiet: options.quiet });
    if (options.cells.includes(FACE_DOWN)) $("#edit-tip").textContent = "已帶入本局，暗子依剩餘種類重新隨機分配。";
  };
  undo.onclick = () => replace(history.pop()!);
  dialog.addEventListener("input", () => render());
  dialog.addEventListener("keydown", (e) => e.stopPropagation());
  $("#edit-cancel").onclick = () => dialog.close();
  start.onclick = () => dialog.close("start");
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (dialog.returnValue !== "start") return options.onClose();
    const initial = position();
    if ($<HTMLInputElement>("#edit-shuffle input").checked) {
      const hidden = layout.filter((p) => p >= HIDDEN).map((p) => p - HIDDEN);
      initial.layout = distribute(layout, hidden);
    }
    options.onStart(initial, rule.value === "free", selected("mode") === "human" ? "human" : "local");
  });
  document.body.append(dialog);
  render();
  dialog.showModal();
}
