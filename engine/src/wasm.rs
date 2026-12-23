//! 給網頁用的 WebAssembly 介面。所有棋局狀態都留在 Rust 端。

use crate::board::*;
use crate::game::*;
use crate::moe::*;
use crate::{expanded::ExpandedEval, search::LearnedEval};
use wasm_bindgen::prelude::*;

const LIGHTNING: &[u8] = include_bytes!("../models/lightning.cxe");

#[wasm_bindgen]
#[derive(Clone, Copy)]
pub enum EngineModel {
    Light,
    Lightning,
}

impl EngineModel {
    fn name(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Lightning => "lightning",
        }
    }
}

#[wasm_bindgen]
pub struct CdcGame {
    game: Game,
    initial: Game,
    seed: u64,
    models: [EngineModel; 2],
    /// 每個 slot 一顆獨立的大腦（各自的置換表與亂數），AI 對戰時雙方互不共享搜尋結果
    brains: Vec<Brain>,
}

fn mv_json(m: Move) -> String {
    format!("{{\"from\":{},\"to\":{},\"flip\":{}}}", m.from, m.to, m.is_flip())
}

#[wasm_bindgen]
impl CdcGame {
    #[wasm_bindgen(constructor)]
    pub fn new(seed: f64, model_a: EngineModel, model_b: EngineModel) -> CdcGame {
        let s = seed as u64;
        let mut rng = Rng::new(s);
        let game = Game::new(&mut rng);
        CdcGame {
            initial: game.clone(),
            game,
            seed: s,
            models: [model_a, model_b],
            brains: Vec::new(),
        }
    }

    /// 開局前套用殘局及和棋規則。空陣列沿用種子發牌、首翻定色。
    pub fn configure(&mut self, layout: &[u8], side: u8, quiet: u16, free_chase: bool) -> bool {
        if !self.game.moves.is_empty() || side > BLACK {
            return false;
        }
        let rule = if free_chase { DrawRule::FreeChase } else { DrawRule::Standard };
        let opening = if layout.is_empty() {
            if quiet != 0 {
                return false;
            }
            let mut game = Game::new(&mut Rng::new(self.seed));
            game.draw_rule = rule;
            game
        } else if let Some(game) = Game::from_layout(layout, side, quiet, rule) {
            game
        } else {
            return false;
        };
        self.brains.clear();
        self.initial = opening.clone();
        self.game = opening;
        true
    }

    fn make_brain(seed: u64, slot: usize, model: EngineModel) -> Brain {
        let mut brain = Brain::new(seed.wrapping_mul(31).wrapping_add(7 + slot as u64 * 0x9E37_79B9), 22);
        if let EngineModel::Lightning = model {
            let evaluator = ExpandedEval::from_bytes(LIGHTNING).expect("embedded Lightning evaluator must be valid");
            brain.searcher.set_evaluator(Some(LearnedEval::Expanded(evaluator)));
        }
        brain
    }

    /// 取得 slot 的大腦，第一次用到時才配置（置換表約 64MB）
    fn brain(&mut self, slot: u8) -> &mut Brain {
        let slot = slot as usize;
        while self.brains.len() <= slot {
            let i = self.brains.len();
            let b = Self::make_brain(self.seed, i, self.models[i]);
            self.brains.push(b);
        }
        &mut self.brains[slot]
    }

    /// 32 格：0..13 棋子、14 蓋牌、15 空格。index = row*8 + col，row 0 在最下方。
    pub fn cells(&self) -> Vec<u8> {
        self.game.pos.cells.to_vec()
    }
    pub fn side(&self) -> u8 {
        self.game.pos.side
    }
    pub fn assigned(&self) -> bool {
        self.game.pos.assigned
    }
    pub fn nocap(&self) -> u16 {
        self.game.pos.nocap
    }
    pub fn draw_plies(&self) -> u16 {
        self.game.draw_rule.plies()
    }
    pub fn ply(&self) -> usize {
        self.game.moves.len()
    }
    /// 被吃掉的子數（14）
    pub fn captured(&self) -> Vec<u8> {
        self.game.captured.to_vec()
    }
    /// 尚未翻開的子數（14）
    pub fn pool(&self) -> Vec<u8> {
        self.game.pos.pool.to_vec()
    }
    /// 合法著法，編碼 from | to << 5（翻子 from == to）。終局後沒有可下的著法。
    pub fn legal_moves(&self) -> Vec<u16> {
        if self.game.outcome() != Outcome::Ongoing {
            return Vec::new();
        }
        self.game.legal().iter().map(|m| m.encode()).collect()
    }
    /// 走棋；回傳翻出或吃到的子（15 = 無），非法回傳 255
    pub fn play(&mut self, from: u8, to: u8) -> u8 {
        let m = Move { from, to };
        if !self.game.legal().contains(&m) || self.game.outcome() != Outcome::Ongoing {
            return 255;
        }
        self.game.play(m)
    }
    /// -1 進行中，0 紅勝，1 黑勝，2 和棋
    pub fn outcome(&self) -> i32 {
        match self.game.outcome() {
            Outcome::Ongoing => -1,
            Outcome::Win(c) => c as i32,
            Outcome::Draw => 2,
        }
    }
    /// 終局原因：""（進行中）、"annihilated"（子被吃光）、"blocked"（無子可動）、"no_progress"、"repetition"
    pub fn outcome_reason(&self) -> String {
        let pos = &self.game.pos;
        match self.game.outcome() {
            Outcome::Ongoing => "",
            Outcome::Win(_) => {
                if pos.alive_color(pos.side) == 0 {
                    "annihilated"
                } else {
                    "blocked"
                }
            }
            Outcome::Draw => {
                if pos.nocap >= self.draw_plies() {
                    "no_progress"
                } else {
                    "repetition"
                }
            }
        }
        .to_string()
    }
    /// 悔棋 n 步（重新播放）
    pub fn undo(&mut self, n: usize) {
        let keep = self.game.moves.len().saturating_sub(n);
        let mut g = self.initial.clone();
        for &(m, _) in &self.game.moves[..keep] {
            g.play(m);
        }
        self.game = g;
    }
    /// 著法紀錄 JSON：[{from,to,flip,info}]
    pub fn history_json(&self) -> String {
        let items: Vec<String> = self
            .game
            .moves
            .iter()
            .map(|(m, info)| {
                format!(
                    "{{\"from\":{},\"to\":{},\"flip\":{},\"info\":{}}}",
                    m.from,
                    m.to,
                    m.is_flip(),
                    info
                )
            })
            .collect();
        format!("[{}]", items.join(","))
    }
    pub fn set_variety(&mut self, slot: u8, v: f64) {
        self.brain(slot).variety = v;
    }
    /// 以 slot 的大腦思考（不落子），回傳 JSON
    pub fn think(&mut self, slot: u8, time_ms: f64) -> String {
        self.brain(slot);
        let d = self.brains[slot as usize].decide(&self.game, time_ms);
        let experts: Vec<String> = d
            .experts
            .iter()
            .map(|e| format!("{{\"name\":\"{}\",\"weight\":{:.4}}}", e.name, e.weight))
            .collect();
        let cands: Vec<String> = d
            .candidates
            .iter()
            .map(|(m, s)| format!("{{\"move\":{},\"score\":{}}}", mv_json(*m), s))
            .collect();
        let pv: Vec<String> = d.pv.iter().map(|m| mv_json(*m)).collect();
        format!(
            "{{\"model\":\"{}\",\"move\":{},\"score\":{},\"depth\":{},\"nodes\":{},\"timeMs\":{:.0},\"pv\":[{}],\"experts\":[{}],\"candidates\":[{}]}}",
            self.models[slot as usize].name(),
            mv_json(d.mv),
            d.score,
            d.depth,
            d.nodes,
            d.time_ms,
            pv.join(","),
            experts.join(","),
            cands.join(",")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_game() -> CdcGame {
        CdcGame::new(731.0, EngineModel::Light, EngineModel::Lightning)
    }

    #[test]
    fn custom_opening_preserves_hidden_pieces_and_counts_on_undo() {
        let mut game = new_game();
        let cannon = piece(RED, CANNON);
        let horse = piece(BLACK, HORSE);
        let king = piece(BLACK, KING);
        let mut layout = [EMPTY; NSQ];
        layout[0] = cannon;
        layout[3] = 16 + horse;
        layout[7] = king;
        assert!(game.configure(&layout, RED, 49, true));
        assert!(game.assigned());
        assert_eq!(game.cells()[3], HIDDEN);
        assert_eq!(game.pool()[horse as usize], 1);
        assert_eq!(game.captured()[horse as usize], 1);
        assert_eq!(game.play(0, 7), king);
        assert_eq!(game.nocap(), 0);
        assert_eq!(game.outcome(), -1); // 黑方尚有未翻的馬
        assert_eq!(game.play(3, 3), horse);
        assert_eq!(game.pool()[horse as usize], 0);
        game.undo(2);
        assert_eq!((game.ply(), game.side(), game.nocap(), game.draw_plies()), (0, RED, 49, 50));
        assert_eq!(game.captured()[king as usize], 0);
        assert_eq!(game.play(3, 3), horse);
        assert_eq!(game.nocap(), 0);
        assert_eq!(game.side(), BLACK); // 已指定陣營，翻子不重新分色
    }

    #[test]
    fn rejects_malformed_openings_without_replacing_the_game() {
        let mut game = new_game();
        let mut layout = [EMPTY; NSQ];
        layout[0] = piece(RED, KING);
        assert!(!game.configure(&layout, RED, 0, false));
        layout[1] = piece(BLACK, PAWN);
        assert!(!game.configure(&layout[..31], RED, 0, false));
        assert!(!game.configure(&layout, 2, 0, false));
        assert!(!game.configure(&layout, RED, 50, true));
        assert!(!game.configure(&layout, RED, 60, false));
        for invalid in [HIDDEN, 16 + piece(RED, KING), 30, 255] {
            layout[2] = invalid;
            assert!(!game.configure(&layout, RED, 0, false));
        }
        assert!(!game.assigned());
        assert_eq!(game.draw_plies(), 60);
        assert!(game.configure(&[], RED, 0, true));
        assert_eq!(game.draw_plies(), 50);
        assert_eq!(game.play(0, 0), new_game().play(0, 0));
        game.undo(1);
        assert!(!game.assigned());
        assert_eq!(game.draw_plies(), 50);
    }

    #[test]
    fn repetition_only_ends_a_standard_game() {
        let mut layout = [EMPTY; NSQ];
        layout[0] = piece(RED, CHARIOT);
        layout[9] = piece(BLACK, HORSE);
        let cycle = [(0, 1), (9, 8), (1, 0), (8, 9)];
        for (free, quiet, plies, reason) in [
            (false, 0, 8, "repetition"),
            (false, 58, 2, "no_progress"),
            (true, 0, 50, "no_progress"),
        ] {
            let mut game = new_game();
            assert!(game.configure(&layout, RED, quiet, free));
            for i in 0..plies {
                assert_eq!(game.outcome(), -1);
                let (from, to) = cycle[i % cycle.len()];
                assert_eq!(game.play(from, to), EMPTY);
            }
            assert_eq!(game.outcome(), 2);
            assert_eq!(game.outcome_reason(), reason);
            assert!(game.legal_moves().is_empty());
            let (from, to) = cycle[plies % cycle.len()];
            assert_eq!(game.play(from, to), 255);
            let history = game.history_json();
            game.undo(1);
            assert_eq!(game.outcome(), -1);
            let (from, to) = cycle[(plies - 1) % cycle.len()];
            assert!(game.legal_moves().contains(&Move { from, to }.encode()));
            assert_eq!(game.play(from, to), EMPTY);
            assert_eq!(game.history_json(), history);
            assert_eq!(game.outcome(), 2);
            assert_eq!(game.outcome_reason(), reason);
            assert!(game.legal_moves().is_empty());
        }
    }

    #[test]
    fn search_respects_the_custom_clock_without_prior_history() {
        let mut layout = [EMPTY; NSQ];
        layout[0] = piece(RED, ADVISOR);
        layout[31] = piece(BLACK, PAWN);
        for (free, quiet) in [(false, 58), (true, 49)] {
            let mut game = new_game();
            assert!(game.configure(&layout, RED, quiet, free));
            let mut brain = Brain::new(731, 12);
            brain.searcher.cfg.max_depth = 3;
            let d = brain.decide(&game.game, 100.0);
            assert_eq!(d.score, -brain.searcher.cfg.contempt);
            assert_eq!(game.play(d.mv.from, d.mv.to), EMPTY);
            if !free {
                assert_eq!(game.outcome(), -1);
                assert_eq!(game.play(31, 30), EMPTY);
            }
            assert_eq!(game.outcome_reason(), "no_progress");
        }
    }

    #[test]
    fn model_slots_match_original_and_learned_search() {
        let mut different_scores = false;
        for (model_a, model_b) in [
            (EngineModel::Light, EngineModel::Lightning),
            (EngineModel::Lightning, EngineModel::Light),
        ] {
            let mut game = CdcGame::new(731.0, model_a, model_b);
            let mut cells = [EMPTY; NSQ];
            let mut captured = std::array::from_fn(|i| INIT_COUNT[i % 7]);
            for (square, piece) in [
                (0, piece(RED, CHARIOT)),
                (8, piece(RED, PAWN)),
                (23, piece(BLACK, HORSE)),
                (31, piece(BLACK, CANNON)),
            ] {
                cells[square] = piece;
                captured[piece as usize] -= 1;
            }
            game.game.pos = Pos::from_parts(cells, captured, RED, true, 0);
            game.game.history = vec![game.game.pos.hash];
            let mut scores = [0; 2];
            for slot in 0..2 {
                let mut reference = Brain::new(731 * 31 + 7 + slot as u64 * 0x9E37_79B9, 22);
                if let EngineModel::Lightning = game.models[slot] {
                    reference.searcher.set_evaluator(Some(LearnedEval::Expanded(
                        ExpandedEval::from_bytes(LIGHTNING).unwrap(),
                    )));
                }
                for searcher in [&mut reference.searcher, &mut game.brain(slot as u8).searcher] {
                    searcher.cfg.node_limit = Some(4096);
                    searcher.cfg.max_depth = 3;
                    searcher.cfg.flip_min_depth = 5;
                    searcher.use_tb = false;
                }
                let expected = reference.searcher.think(&game.game.pos, &game.game.history);
                let actual = game.brains[slot].searcher.think(&game.game.pos, &game.game.history);
                assert_eq!(actual.depth, 3);
                assert_eq!(
                    (actual.best, actual.score, actual.depth, actual.nodes),
                    (expected.best, expected.score, expected.depth, expected.nodes)
                );
                scores[slot] = actual.score;
            }
            different_scores |= scores[0] != scores[1];
        }
        assert!(different_scores, "fixture must distinguish the two evaluators");
    }
}
