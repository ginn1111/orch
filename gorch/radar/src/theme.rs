//! Colours and icons: Nerd Font Mono glyphs (one cell wide) for the board, ASCII letters for the radar.

use ratatui::style::{Color, Modifier, Style};

use crate::model::Point;

pub const I_BOARD: &str = "\u{f0ca}";
pub const I_SPEC: &str = "\u{f07b}";
pub const I_WARN: &str = "\u{f071}";
pub const I_ABANDONED: &str = "\u{d7}";

pub const RED: u8 = 203;
pub const DARK_RED: u8 = 124;
pub const DIM: u8 = 66;
pub const RULE: u8 = 240;
pub const SELECTED_BG: u8 = 238;

/// (name, icon, colour) from waiting to merged, then the blocked marker.
pub const STAGES: [(&str, &str, u8); 6] = [
    ("Wait", "\u{f017}", 250),
    ("Build", "\u{f0ad}", 81),
    ("Review", "\u{f002}", 221),
    ("PR", "\u{f126}", 177),
    ("Done", "\u{f00c}", 84),
    ("Blocked", I_WARN, RED),
];

/// ASCII stand-ins for the `STAGES` icons.
pub const STAGE_LETTERS: [&str; 6] = ["W", "B", "R", "P", "D", "!"];

pub fn xterm(n: u8) -> (u8, u8, u8) {
    match n {
        16..=231 => {
            let l = [0, 95, 135, 175, 215, 255];
            let n = n - 16;
            (
                l[(n / 36) as usize],
                l[(n / 6 % 6) as usize],
                l[(n % 6) as usize],
            )
        }
        232..=255 => {
            let v = 8 + 10 * (n - 232);
            (v, v, v)
        }
        _ => (128, 128, 128),
    }
}

pub fn c(n: u8) -> Color {
    let (r, g, b) = xterm(n);
    Color::Rgb(r, g, b)
}

pub fn fg(n: u8) -> Style {
    Style::new().fg(c(n))
}

pub fn bold(n: u8) -> Style {
    fg(n).add_modifier(Modifier::BOLD)
}

/// Index into `STAGES` of the Task's lifecycle stage (0 waiting .. 4 merged).
pub fn stage(p: &Point) -> usize {
    5 - p.ring.clamp(1, 5) as usize
}

pub fn icon(p: &Point) -> &'static str {
    if p.phase == "abandoned" {
        I_ABANDONED
    } else if p.blocked {
        I_WARN
    } else {
        STAGES[stage(p)].1
    }
}

/// One ASCII character for the Task: its stage letter, `!` when blocked, `x` when abandoned.
pub fn letter(p: &Point) -> &'static str {
    if p.phase == "abandoned" {
        "x"
    } else if p.blocked {
        "!"
    } else {
        STAGE_LETTERS[stage(p)]
    }
}

/// Colour of a Task. Blocked Tasks pulse between two reds on `ms`.
pub fn tone_rgb(p: &Point, ms: u64) -> (u8, u8, u8) {
    if p.blocked {
        let t = (ms % 1200) as f32 / 1200.0;
        let blink = 1.0 - (2.0 * t - 1.0).abs();
        let (a, b) = (xterm(DARK_RED), xterm(RED));
        let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * blink).round() as u8;
        (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
    } else if p.phase == "abandoned" {
        xterm(DIM)
    } else {
        xterm(STAGES[stage(p)].2)
    }
}

pub fn tone(p: &Point, ms: u64) -> Color {
    let (r, g, b) = tone_rgb(p, ms);
    Color::Rgb(r, g, b)
}
