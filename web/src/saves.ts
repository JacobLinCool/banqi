import { decodeRecord, encodeRecord, type GameRecord } from "./replay";

const PREFIX = "cdc-save-";
const MODES = { local: "雙人對戰", human: "人機對弈", ai: "電腦對戰" };
const dateFormat = new Intl.DateTimeFormat("zh-TW", { dateStyle: "short", timeStyle: "short", hour12: false });
const unavailable = "無法使用瀏覽器儲存空間，請檢查權限或可用容量。";

interface Entry {
  name: string;
  time: number;
  code: string;
  ended: boolean;
}

function parse(raw: string | null): Entry | null {
  try {
    const entry = JSON.parse(raw ?? "null") as Entry;
    if (typeof entry.name === "string" && typeof entry.code === "string" && typeof entry.ended === "boolean"
      && Number.isFinite(entry.time) && Number.isFinite(new Date(entry.time).getTime())) return entry;
  } catch { /* 只略過壞掉的那一局 */ }
  return null;
}

function description(r: GameRecord) {
  return `${r.position ? "殘局 · " : ""}${MODES[r.mode]} · 第 ${r.moves.length} 步 · ${r.freeChase ? "50 步" : "競賽制"}`;
}

function button(text: string, action: () => void, cls = "btn") {
  const el = document.createElement("button");
  el.type = "button";
  el.className = cls;
  el.textContent = text;
  el.onclick = action;
  return el;
}

function modal(title: string, onClose: () => void) {
  const dialog = document.createElement("dialog");
  dialog.className = "save-dialog";
  dialog.setAttribute("aria-label", title);
  const heading = document.createElement("h2");
  heading.textContent = title;
  const message = document.createElement("p");
  message.className = "muted";
  message.textContent = "棋局僅保存在這台裝置的目前瀏覽器。";
  message.setAttribute("role", "status");
  dialog.append(heading, message);
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (!dialog.returnValue) onClose();
  });
  document.body.append(dialog);
  return { dialog, message };
}

export function saveDialog(record: GameRecord, ended: boolean, onClose: () => void, notify: (msg: string) => void) {
  const { dialog, message } = modal("儲存棋局", onClose);
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.textContent = description(record);
  const input = document.createElement("input");
  input.setAttribute("aria-label", "棋局名稱");
  input.placeholder = "輸入棋局名稱";
  input.maxLength = 50;
  input.required = true;
  input.value = `${record.position ? "自訂殘局" : MODES[record.mode]} ${dateFormat.format(Date.now())}`;
  label.append(input);
  const controls = document.createElement("div");
  controls.className = "actions";
  const save = document.createElement("button");
  save.className = "btn primary";
  save.textContent = "儲存";
  controls.append(button("取消", () => dialog.close()), save);
  form.append(label, controls);
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) {
      message.textContent = "請輸入棋局名稱。";
      return input.focus();
    }
    const entry: Entry = { name, time: Date.now(), code: encodeRecord(record), ended };
    try {
      localStorage.setItem(PREFIX + crypto.getRandomValues(new Uint32Array(3)).join("-"), JSON.stringify(entry));
    } catch {
      message.textContent = unavailable;
      return;
    }
    dialog.close();
    notify("已儲存棋局");
  };
  dialog.append(form);
  dialog.showModal();
  input.select();
}

export function loadDialog(onLoad: (r: GameRecord, replay: boolean) => void, onClose: () => void) {
  const { dialog, message } = modal("載入棋局", onClose);
  const list = document.createElement("div");
  list.className = "save-list";
  const refresh = () => {
    list.replaceChildren();
    let entries: { key: string; entry: Entry | null }[];
    try {
      entries = Object.keys(localStorage).filter(key => key.startsWith(PREFIX))
        .map(key => ({ key, entry: parse(localStorage.getItem(key)) }))
        .sort((a, b) => (b.entry?.time ?? 0) - (a.entry?.time ?? 0));
    } catch {
      message.textContent = unavailable;
      return;
    }
    if (!entries.length) message.textContent = "還沒有存檔。點「儲存棋局」後就可以從這裡繼續下。";
    for (const { key, entry } of entries) {
      const r = entry && decodeRecord(entry.code);
      const row = document.createElement("section");
      const heading = document.createElement("b");
      heading.textContent = entry?.name || "無法辨識的存檔";
      const meta = document.createElement("div");
      meta.className = "muted";
      meta.textContent = entry && r
        ? `${dateFormat.format(entry.time)} · ${description(r)}${entry.ended ? " · 已結束" : ""}`
        : "存檔已損毀或版本不符";
      const controls = document.createElement("div");
      controls.className = "actions";
      controls.append(button("刪除", () => {
        if (!confirm(`確定刪除「${heading.textContent}」？`)) return;
        try {
          localStorage.removeItem(key);
          refresh();
        } catch { message.textContent = unavailable; }
      }, "link"));
      if (r) {
        const choose = (watch: boolean) => {
          dialog.close("load");
          onLoad(r, watch);
        };
        controls.append(button("回放", () => choose(true)));
        controls.append(button(entry.ended ? "檢視終局" : "繼續對弈", () => choose(false), "btn primary"));
      }
      row.append(heading, meta, controls);
      list.append(row);
    }
  };
  refresh();
  dialog.append(list, button("關閉", () => dialog.close()));
  dialog.showModal();
}
