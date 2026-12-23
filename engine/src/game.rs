//! 真實對局（持有蓋牌下的真實棋子，引擎看不到）。

use crate::board::*;

#[derive(Clone)]
pub struct Rng(pub u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        // splitmix64 打散種子，避免相鄰種子產生相同序列
        let mut z = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        Rng(z | 1)
    }
    pub fn next_u64(&mut self) -> u64 {
        // xorshift64*
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n.max(1)
    }
    pub fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    Ongoing,
    Win(u8), // 勝方顏色
    Draw,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawRule {
    Standard,
    FreeChase,
}

impl DrawRule {
    pub fn plies(self) -> u16 {
        match self {
            Self::Standard => DRAW_PLIES,
            Self::FreeChase => 50,
        }
    }
}

#[derive(Clone)]
pub struct Game {
    pub layout: [u8; NSQ],
    pub pos: Pos,
    pub history: Vec<u64>,
    pub moves: Vec<(Move, u8)>, // 著法與（翻子時）翻出的棋子 / 吃到的棋子
    pub captured: [u8; 14],
    pub draw_rule: DrawRule,
}

impl Game {
    pub fn new(rng: &mut Rng) -> Game {
        let mut bag: Vec<u8> = Vec::with_capacity(32);
        for c in 0..2u8 {
            for t in 0..7u8 {
                for _ in 0..INIT_COUNT[t as usize] {
                    bag.push(piece(c, t));
                }
            }
        }
        for i in (1..bag.len()).rev() {
            let j = rng.below(i as u64 + 1) as usize;
            bag.swap(i, j);
        }
        let mut layout = [0u8; NSQ];
        layout.copy_from_slice(&bag);
        let pos = Pos::new();
        let h = pos.hash;
        Game { layout, pos, history: vec![h], moves: vec![], captured: [0; 14], draw_rule: DrawRule::Standard }
    }

    /// 編輯殘局：0..=13 是明子，15 是空格，16..=29 是蓋住的實際棋子。
    /// 只有 Game 保留暗子的真實位置；搜尋收到的 Pos 只有盤面與剩餘子數。
    pub fn from_layout(input: &[u8], side: u8, quiet: u16, draw_rule: DrawRule) -> Option<Game> {
        if input.len() != NSQ || side > BLACK || quiet >= draw_rule.plies() {
            return None;
        }
        let mut cells = [EMPTY; NSQ];
        let mut layout = [EMPTY; NSQ];
        let mut captured = std::array::from_fn(|i| INIT_COUNT[i % 7]);
        for (sq, &value) in input.iter().enumerate() {
            let (cell, piece) = match value {
                EMPTY => continue,
                0..=13 => (value, value),
                16..=29 => (HIDDEN, value - 16),
                _ => return None,
            };
            let left = &mut captured[piece as usize];
            *left = left.checked_sub(1)?;
            cells[sq] = cell;
            layout[sq] = piece;
        }
        let pos = Pos::from_parts(cells, captured, side, true, quiet);
        if pos.alive_color(RED) == 0 || pos.alive_color(BLACK) == 0 {
            return None;
        }
        Some(Game { layout, history: vec![pos.hash], pos, moves: vec![], captured, draw_rule })
    }

    pub fn legal(&self) -> Vec<Move> {
        let mut ml = MoveList::new();
        self.pos.gen_moves(&mut ml);
        ml.as_slice().to_vec()
    }

    /// 執行著法；回傳翻出 / 吃到的棋子（無則 EMPTY）
    pub fn play(&mut self, m: Move) -> u8 {
        let info;
        if m.is_flip() {
            let p = self.layout[m.from as usize];
            self.pos = self.pos.make_flip(m.from, p);
            info = p;
        } else {
            let v = self.pos.cells[m.to as usize];
            if v < 14 {
                self.captured[v as usize] += 1;
            }
            self.pos = self.pos.make_move(m);
            info = v;
        }
        self.history.push(self.pos.hash);
        self.moves.push((m, info));
        info
    }

    pub fn repetition_count(&self) -> usize {
        let h = self.pos.hash;
        let lim = (self.pos.nocap as usize + 1).min(self.history.len());
        self.history[self.history.len() - lim..].iter().filter(|&&x| x == h).count()
    }

    pub fn outcome(&self) -> Outcome {
        let pos = &self.pos;
        if !pos.assigned {
            return Outcome::Ongoing;
        }
        if pos.alive_color(pos.side) == 0 || !pos.has_moves() {
            return Outcome::Win(pos.side ^ 1);
        }
        if pos.nocap >= self.draw_rule.plies() {
            return Outcome::Draw;
        }
        if self.draw_rule == DrawRule::Standard && self.repetition_count() >= 3 {
            return Outcome::Draw;
        }
        Outcome::Ongoing
    }
}
