//! Colours and Nerd Font Mono icons. Every glyph here is one cell wide.

use ratatui::style::{Color, Modifier, Style};

use crate::model::Point;

pub const I_RADAR: &str = "\u{f05b}";
pub const I_LEFT: &str = "\u{f053}";
pub const I_RIGHT: &str = "\u{f054}";
pub const I_INFO: &str = "\u{f05a}";
pub const I_WARN: &str = "\u{f071}";
pub const I_ABANDONED: &str = "\u{f00d}";
pub const I_EXPAND: &str = "\u{f065}";
pub const I_QUIT: &str = "\u{f011}";
pub const I_CLOCK: &str = "\u{f017}";

pub const RED: u8 = 203;
pub const DARK_RED: u8 = 124;
pub const DIM: u8 = 66;

/// Per ring from the centre (merged) to the rim (waiting).
const RING_COLORS: [u8; 5] = [84, 177, 221, 81, 250];

/// (name, icon, colour) from waiting to blocked.
pub const STAGES: [(&str, &str, u8); 6] = [
    ("Wait", "\u{f017}", 250),
    ("Build", "\u{f0ad}", 81),
    ("Review", "\u{f002}", 221),
    ("PR", "\u{f126}", 177),
    ("Done", "\u{f00c}", 84),
    ("Blocked", I_WARN, RED),
];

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

pub fn icon(p: &Point) -> &'static str {
    if p.phase == "abandoned" {
        I_ABANDONED
    } else if p.blocked {
        I_WARN
    } else {
        STAGES[5 - p.ring.clamp(1, 5) as usize].1
    }
}

/// Resting colour of a point. `blink` in 0..=1 drives the red pulse of blocked points.
pub fn point_color(p: &Point, blink: f32) -> (u8, u8, u8) {
    if p.blocked {
        let (a, b) = (xterm(DARK_RED), xterm(RED));
        let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * blink).round() as u8;
        (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
    } else if p.phase == "abandoned" {
        xterm(DIM)
    } else {
        xterm(RING_COLORS[p.ring.clamp(1, 5) as usize - 1])
    }
}

/// Colour of a point in text (badges, list rows), with the blocked pulse on `ms`.
pub fn point_index(p: &Point, ms: u64) -> u8 {
    if p.blocked {
        if ms % 1200 < 600 {
            RED
        } else {
            DARK_RED
        }
    } else if p.phase == "abandoned" {
        DIM
    } else {
        RING_COLORS[p.ring.clamp(1, 5) as usize - 1]
    }
}
