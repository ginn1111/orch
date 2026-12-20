//! Scope geometry and the ASCII scope.
//!
//! [`Cache`] holds the disc geometry for a size and [`place`] puts every Task on its cell. The ASCII
//! look paints rings, Spec spokes, the sweep arm and the Task letters straight into the buffer; the
//! kitty look draws the same scope as images (see `kitty.rs`).

use std::f32::consts::{PI, TAU};

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier},
};

use crate::{
    model::Point,
    theme::{letter, tone_rgb, xterm, STAGES},
};

pub(crate) type Rgb = (u8, u8, u8);

/// Sweep wedge width: 35 degrees.
const WEDGE: f32 = 0.61;

pub(crate) fn rgb(c: Rgb) -> Color {
    Color::Rgb(c.0, c.1, c.2)
}

pub(crate) fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t.clamp(0.0, 1.0)).round() as u8;
    (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
}

/// Disc geometry for a `w` x `h` cell area. Pixel `(x, y)` covers column `x` and half `y % 2` of row
/// `y / 2`; the disc is centred at `(cx, cy)` in that pixel space and `rmax` is its radius.
#[derive(Default)]
pub(crate) struct Cache {
    w: usize,
    h: usize,
    pub rmax: f32,
    pub cx: f32,
    pub cy: f32,
}

impl Cache {
    pub fn resize(&mut self, w: usize, h: usize) {
        if self.w == w && self.h == h {
            return;
        }
        self.w = w;
        self.h = h;
        // Centre on a pixel centre so the axes are one pixel wide.
        (self.cx, self.cy) = (w as f32 / 2.0 - 0.5, (2 * h) as f32 / 2.0 - 0.5);
        self.rmax = (w as f32 / 2.0 - 2.0).min(h as f32 - 1.0).max(1.0);
    }
}

/// A Task point's cell inside the scope area.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Placed {
    pub idx: usize,
    pub col: u16,
    pub row: u16,
}

/// Put every point on its ideal cell, or the nearest free one. Each point reserves five cells in its
/// row (itself, its two chevron cells and one spare on each side), so hit regions never overlap.
/// Returns `None` when the area is too small or some point cannot be placed.
pub(crate) fn place(points: &[Point], cache: &Cache) -> Option<Vec<Placed>> {
    let (w, h) = (cache.w as i32, cache.h as i32);
    if w < 6 || h < 3 {
        return None;
    }
    let mut taken = vec![false; (w * h) as usize];
    let mut placed = Vec::with_capacity(points.len());
    for (idx, p) in points.iter().enumerate() {
        let r = cache.rmax * p.ring as f32 / 5.0;
        let a = p.angle as f32;
        let px = cache.cx + 0.5 + r * a.sin();
        let py = cache.cy + 0.5 - r * a.cos();
        let col = (px.floor() as i32).clamp(1, w - 2);
        let row = ((py / 2.0).floor() as i32).clamp(0, h - 1);
        let free = |x: i32, y: i32| {
            (1..w - 1).contains(&x) && (0..h).contains(&y) && !taken[(y * w + x) as usize]
        };
        let spot = (0..w.max(h)).find_map(|d| {
            (row - d..=row + d)
                .flat_map(|y| (col - d..=col + d).map(move |x| (x, y)))
                .filter(|&(x, y)| (x - col).abs().max((y - row).abs()) == d && free(x, y))
                .min_by_key(|&(x, y)| (x - col).pow(2) + 4 * (y - row).pow(2))
        })?;
        for x in spot.0 - 2..=spot.0 + 2 {
            if (0..w).contains(&x) {
                taken[(spot.1 * w + x) as usize] = true;
            }
        }
        placed.push(Placed {
            idx,
            col: spot.0 as u16,
            row: spot.1 as u16,
        });
    }
    Some(placed)
}

/// The sweep arm and the poll ping at one instant. The arm turns once per poll.
#[derive(Clone, Copy)]
pub(crate) struct Beam {
    /// Arm angle in the maths convention (counter-clockwise from east); it turns clockwise from the top.
    pub angle: f32,
    /// Seconds per turn.
    secs: f32,
    /// 0..1 over the first 0.7s of each turn, then 1: a ring spreading from the centre.
    ping: f32,
}

impl Beam {
    pub fn at(ms: u64, period_ms: u64) -> Self {
        let into = (ms % period_ms) as f32;
        Beam {
            angle: PI / 2.0 - into / period_ms as f32 * TAU,
            secs: period_ms as f32 / 1000.0,
            ping: into / 700.0,
        }
    }

    /// Afterglow of a Task the arm has just passed: 1 at the arm, fading over 1.2s.
    fn glow(&self, p: &Point) -> f32 {
        let maths = PI / 2.0 - p.angle as f32;
        let since = (maths - self.angle).rem_euclid(TAU) / TAU * self.secs;
        (1.0 - since / 1.2).max(0.0)
    }
}

/// Write one glyph over a cell, leaving the terminal background (and any kitty image) behind it.
pub(crate) fn put(buf: &mut Buffer, x: i32, y: i32, s: &str, color: Rgb, bold: bool) {
    let a = *buf.area();
    if x < a.x as i32 || y < a.y as i32 || x >= a.right() as i32 || y >= a.bottom() as i32 {
        return;
    }
    let cell = &mut buf[(x as u16, y as u16)];
    cell.set_symbol(s).set_fg(rgb(color)).set_bg(Color::Reset);
    cell.modifier = if bold {
        Modifier::BOLD
    } else {
        Modifier::empty()
    };
}

pub(crate) fn put_text(buf: &mut Buffer, x: i32, y: i32, s: &str, color: Rgb, bold: bool) {
    let mut tmp = [0u8; 4];
    for (k, ch) in s.chars().enumerate() {
        put(buf, x + k as i32, y, ch.encode_utf8(&mut tmp), color, bold);
    }
}

/// Half of a square pixel's extent along the unit normal (nx, ny), slightly thinned: a line covers
/// the pixel when its distance from the pixel centre is within this.
fn half_extent(nx: f32, ny: f32) -> f32 {
    0.42 * (nx.abs() + ny.abs())
}

/// Each cell holds two square pixels, top and bottom. `'` lights the top one, `.` the bottom one,
/// `:` (or `|` on a near vertical stroke) both: twice the vertical resolution of plain line glyphs.
fn pix_char(top: bool, bottom: bool, vertical: bool) -> Option<&'static str> {
    match (top, bottom) {
        (true, true) => Some(if vertical { "|" } else { ":" }),
        (true, false) => Some("'"),
        (false, true) => Some("."),
        (false, false) => None,
    }
}

/// The scope in plain ASCII on the terminal background: rings drawn with `.` `'` `:` at half-row
/// resolution and tinted by stage, dim Spec spokes, a bright arm with a `:` / `.` trail.
pub(crate) fn paint_ascii(buf: &mut Buffer, disc: Rect, cache: &Cache, sectors: usize, beam: Beam) {
    let (cx, cy, rmax) = (cache.cx, cache.cy, cache.rmax);
    let (sweep, ping) = (beam.angle, beam.ping);
    let step = rmax / 5.0;
    let rings: Vec<Rgb> = (1..=5)
        .map(|k| mix(xterm(240), xterm(STAGES[5 - k].2), 0.6))
        .collect();
    let spoke = xterm(238);
    let (green, bright, dark) = (xterm(84), xterm(157), xterm(22));
    let (sw_x, sw_y) = (sweep.cos(), sweep.sin());
    let arm_ext = half_extent(sw_y, sw_x);
    let arm_vertical = sw_x.abs() < 0.4;
    let bounds: Vec<(f32, f32)> = (0..sectors)
        .map(|s| {
            let b = TAU * s as f32 / sectors as f32;
            (b.sin(), b.cos())
        })
        .collect();
    // Which strokes light the pixel centred at (x, y): ring index (1..=5), spoke, arm.
    let ring_at = |x: f32, y: f32| -> Option<usize> {
        let r = (x * x + y * y).sqrt();
        let k = (r / step).round();
        let (ux, uy) = (x / r.max(0.01), y / r.max(0.01));
        ((1.0..=5.0).contains(&k) && (r - k * step).abs() <= half_extent(ux, uy))
            .then_some(k as usize)
    };
    let spoke_at = |x: f32, y: f32| -> bool {
        let r = (x * x + y * y).sqrt();
        sectors > 1
            && r > step * 0.7
            && r < rmax - 0.5
            && bounds.iter().any(|&(sb, cb)| {
                x * sb + y * cb > 0.0 && (x * cb - y * sb).abs() <= half_extent(cb, sb)
            })
    };
    let arm_at = |x: f32, y: f32| -> bool {
        let r = (x * x + y * y).sqrt();
        (1.1..=rmax).contains(&r)
            && x * sw_x + y * sw_y > 0.0
            && (x * sw_y - y * sw_x).abs() <= arm_ext
    };
    for row in 0..disc.height {
        for col in 0..disc.width {
            let cell = &mut buf[(disc.x + col, disc.y + row)];
            cell.reset();
            let x = col as f32 + 0.5 - cx;
            let (yt, yb) = (cy - (2.0 * row as f32 + 0.5), cy - (2.0 * row as f32 + 1.5));
            let y = (yt + yb) / 2.0;
            let r = (x * x + y * y).sqrt();
            if r > rmax + 1.5 {
                continue;
            }
            let a = y.atan2(x);
            let mut sym: Option<(&str, Rgb, bool)> = None;
            let (rt, rb) = (ring_at(x, yt), ring_at(x, yb));
            if r < 1.1 {
                sym = Some(("+", green, true));
            } else if let Some(k) = rt.or(rb) {
                let vertical = (x / r).abs() > 0.85;
                let ping_k = if ping < 1.0 {
                    (1.0 - (r - ping * rmax).abs() / 2.0).max(0.0) * (1.0 - ping)
                } else {
                    0.0
                };
                let s = pix_char(rt.is_some(), rb.is_some(), vertical).unwrap_or(".");
                sym = Some((s, mix(rings[k - 1], bright, ping_k), k == 5));
            } else if let Some(s) = pix_char(spoke_at(x, yt), spoke_at(x, yb), false) {
                sym = Some((s, spoke, false));
            }
            if (1.1..=rmax).contains(&r) {
                let off = (a - sweep).rem_euclid(TAU);
                if let Some(s) = pix_char(arm_at(x, yt), arm_at(x, yb), arm_vertical) {
                    sym = Some((s, bright, true));
                } else if off < WEDGE {
                    // A light trail: rings pick up green, open space gets a sparse dither of dots.
                    let t = 1.0 - off / WEDGE;
                    let dither = (row + col) % 2 == 0;
                    sym = match sym {
                        Some((s, col, b)) => Some((s, mix(col, green, t * 0.7), b)),
                        None if t > 0.8 => Some((":", mix(dark, green, t * 0.7), false)),
                        None if t > 0.4 && dither => Some((".", mix(dark, green, t * 0.6), false)),
                        None => None,
                    };
                }
            }
            if let Some((s, col, b)) = sym {
                cell.set_symbol(s).set_fg(rgb(col));
                if b {
                    cell.modifier = Modifier::BOLD;
                }
            }
        }
    }
}

/// Task letters on the ASCII scope, brightened by the arm's afterglow; `[` `]` frame the selection.
pub(crate) fn points_ascii(
    buf: &mut Buffer,
    area: Rect,
    pts: &[Point],
    placed: &[Placed],
    selected: Option<usize>,
    ms: u64,
    beam: Beam,
) {
    let mut order: Vec<&Placed> = placed.iter().collect();
    order.sort_by_key(|p| Some(p.idx) == selected);
    for pl in order {
        let p = &pts[pl.idx];
        let (x, y) = ((area.x + pl.col) as i32, (area.y + pl.row) as i32);
        let t = mix(tone_rgb(p, ms), (255, 255, 255), 0.6 * beam.glow(p));
        if Some(pl.idx) == selected {
            put(buf, x - 1, y, "[", (255, 255, 255), true);
            put(buf, x + 1, y, "]", (255, 255, 255), true);
        } else {
            // Clear a cell either side so the letter never merges with a ring.
            put(buf, x - 1, y, " ", t, false);
            put(buf, x + 1, y, " ", t, false);
        }
        put(buf, x, y, letter(p), t, true);
    }
}
