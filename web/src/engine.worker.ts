/// <reference lib="webworker" />
import { CdcGame, EngineModel as WasmModel, initSync } from "./pkg/cdc_engine.js";
import wasmBase64 from "./pkg/cdc_engine_bg.wasm?b64";
import type { Analysis, EngineModel, HistoryEntry, Request, Response, Snapshot } from "./shared";

const bytes = Uint8Array.from(atob(wasmBase64), (c) => c.charCodeAt(0));
initSync({ module: bytes });

let game: CdcGame | null = null;

function wasmModel(model: EngineModel): WasmModel {
  switch (model) {
    case "light": return WasmModel.Light;
    case "lightning": return WasmModel.Lightning;
    default: throw new Error(`未知的引擎版本：${model}`);
  }
}

function snapshot(g: CdcGame): Snapshot {
  return {
    cells: Array.from(g.cells()),
    side: g.side(),
    assigned: g.assigned(),
    nocap: g.nocap(),
    drawPlies: g.draw_plies(),
    ply: g.ply(),
    captured: Array.from(g.captured()),
    pool: Array.from(g.pool()),
    legal: Array.from(g.legal_moves()),
    outcome: g.outcome(),
    reason: g.outcome_reason(),
    history: JSON.parse(g.history_json()) as HistoryEntry[],
  };
}

function handle(req: Request): { state: Snapshot; analysis?: Analysis } {
  if (req.type === "load") {
    const next = new CdcGame(req.seed, wasmModel(req.models[0]), wasmModel(req.models[1]));
    try {
      const p = req.position;
      if ((p || req.freeChase) && !next.configure(Uint8Array.from(p?.layout ?? []), p?.side ?? 0, p?.quiet ?? 0, !!req.freeChase))
        throw new Error("殘局的棋子或和棋計數無效");
      for (const [i, m] of req.moves.entries())
        if (next.play(m & 31, (m >> 5) & 31) === 255) throw new Error(`第 ${i + 1} 步不合法`);
    } catch (err) {
      next.free();
      throw err;
    }
    game?.free();
    game = next;
    return { state: snapshot(game) };
  }
  if (!game) throw new Error("尚未開局");
  switch (req.type) {
    case "play":
      if (game.play(req.from, req.to) === 255) throw new Error("不合法的著法");
      return { state: snapshot(game) };
    case "undo":
      game.undo(req.n);
      return { state: snapshot(game) };
    case "suggest": {
      // 用人機模式電腦那顆大腦，變化度 0 取最佳著；下一次電腦思考會重設它的變化度
      game.set_variety(0, 0);
      return { state: snapshot(game), analysis: JSON.parse(game.think(0, req.timeMs)) as Analysis };
    }
    case "think": {
      game.set_variety(req.slot, req.variety);
      const analysis = JSON.parse(game.think(req.slot, req.timeMs)) as Analysis;
      if (game.play(analysis.move.from, analysis.move.to) === 255) throw new Error("引擎回傳不合法著法");
      return { state: snapshot(game), analysis };
    }
  }
}

self.onmessage = (e: MessageEvent<{ id: number; req: Request }>) => {
  const { id, req } = e.data;
  let res: Response;
  try {
    res = { id, ok: true, ...handle(req) };
  } catch (err) {
    res = { id, ok: false, error: String((err as Error)?.message ?? err) };
  }
  self.postMessage(res);
};
