//! The radar scope: an anti-aliased braille picture drawn from a supersampled coverage buffer.
//!
//! The static layer (rings, crosshair, centre mark) is rasterised once per size into [`Cache`].
//! Each frame only adds the sweep wedge and the Task points.

use std::f32::consts::{PI, TAU};

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier},
    widgets::Widget,
};

use crate::{model::Point, theme};

pub const SWEEP_SECS: f32 = 8.0;
const BG: (u8, u8, u8) = (10, 12, 14);
const BRAILLE: [[u16; 2]; 4] = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
/// Ordered-dither thresholds for the 2x4 dots of a cell.
const DITHER: [[f32; 2]; 4] = [
    [0.5 / 8.0, 4.5 / 8.0],
    [6.5 / 8.0, 2.5 / 8.0],
    [1.5 / 8.0, 5.5 / 8.0],
    [7.5 / 8.0, 3.5 / 8.0],
];
/// Sweep wedge width: 35 degrees.
const WEDGE: f32 = 0.61;

fn rgb(c: (u8, u8, u8)) -> Color {
    Color::Rgb(c.0, c.1, c.2)
}

fn mix(a: (u8, u8, u8), b: (u8, u8, u8), t: f32) -> (u8, u8, u8) {
    let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t.clamp(0.0, 1.0)).round() as u8;
    (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
}

/// Static supersampled layer plus per-dot polar coordinates, rebuilt only when the size changes.
#[derive(Default)]
pub struct Cache {
    pub w: usize,
    pub h: usize,
    pub rmax: f32,
    pub cx: f32,
    pub cy: f32,
    alpha: Vec<f32>,
    color: Vec<(u8, u8, u8)>,
    radius: Vec<f32>,
    angle: Vec<f32>,
}

impl Cache {
    pub fn resize(&mut self, w: usize, h: usize) {
        if self.w == w && self.h == h {
            return;
        }
        self.w = w;
        self.h = h;
        let (dw, dh) = (2 * w, 4 * h);
        let n = dw * dh;
        for v in [&mut self.alpha, &mut self.radius, &mut self.angle] {
            v.clear();
            v.resize(n, 0.0);
        }
        self.color.clear();
        self.color.resize(n, BG);
        // Centre on a dot centre so the axes are one dot wide.
        let (cx, cy) = (dw as f32 / 2.0 - 0.5, dh as f32 / 2.0 - 0.5);
        (self.cx, self.cy) = (cx, cy);
        self.rmax = ((w as f32 - 4.0).min(2.0 * h as f32 - 3.0)).max(1.0);
        let step = self.rmax / 5.0;
        let layers = [242, 241, 240, 239, 238, 236, 84].map(theme::xterm);
        for y in 0..dh {
            for x in 0..dw {
                let i = y * dw + x;
                let (dx, dy) = (x as f32 + 0.5 - cx, cy - (y as f32 + 0.5));
                self.radius[i] = (dx * dx + dy * dy).sqrt();
                self.angle[i] = dy.atan2(dx);
                // 4x4 supersampling with true distances: rings 0..5, crosshair 5, centre mark 6.
                let mut count = [0u8; 7];
                for sj in 0..4 {
                    for si in 0..4 {
                        let px = x as f32 + (si as f32 + 0.5) / 4.0 - cx;
                        let py = cy - (y as f32 + (sj as f32 + 0.5) / 4.0);
                        let r = (px * px + py * py).sqrt();
                        let k = (r / step).round() as i32;
                        if r <= 1.1 || (r - 3.5).abs() <= 0.3 {
                            count[6] += 1;
                        } else if (1..=5).contains(&k) && (r - step * k as f32).abs() <= 0.3 {
                            count[(k - 1) as usize] += 1;
                        } else if r <= self.rmax && (px.abs() <= 0.3 || py.abs() <= 0.3) {
                            count[5] += 1;
                        }
                    }
                }
                let (best, &most) = count
                    .iter()
                    .enumerate()
                    .max_by_key(|&(_, c)| *c)
                    .unwrap_or((0, &0));
                self.alpha[i] = most as f32 / 16.0;
                self.color[i] = layers[best];
            }
        }
    }
}

/// A Task point's cell inside the scope area.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Placed {
    pub idx: usize,
    pub col: u16,
    pub row: u16,
}

/// Put every point on its ideal cell, or the nearest free one. Each point reserves five cells in its
/// row (itself, its two chevron cells and one spare on each side), so hit regions never overlap.
/// Returns `None` when the area is too small or some point cannot be placed.
pub fn place(points: &[Point], cache: &Cache) -> Option<Vec<Placed>> {
    let (w, h) = (cache.w as i32, cache.h as i32);
    if w < 6 || h < 3 {
        return None;
    }
    let mut taken = vec![false; (w * h) as usize];
    let mut placed = Vec::with_capacity(points.len());
    for (idx, p) in points.iter().enumerate() {
        let r = cache.rmax * p.ring as f32 / 5.0;
        let a = p.angle as f32;
        let px = cache.cx + r * a.sin();
        let py = cache.cy - r * a.cos();
        let col = ((px / 2.0).floor() as i32).clamp(1, w - 2);
        let row = ((py / 4.0).floor() as i32).clamp(0, h - 1);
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

/// Sweep angle in the maths convention (counter-clockwise from east) at `ms`; the sweep turns clockwise from the top.
fn sweep_at(ms: u64) -> f32 {
    PI / 2.0 - (ms as f32 / 1000.0 % SWEEP_SECS) / SWEEP_SECS * TAU
}

pub struct Scope<'a> {
    pub cache: &'a Cache,
    pub points: &'a [Point],
    pub placed: &'a [Placed],
    pub selected: Option<usize>,
    pub ms: u64,
}

impl Widget for Scope<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let c = self.cache;
        let (w, h) = (area.width as usize, area.height as usize);
        if (c.w, c.h) != (w, h) {
            return;
        }
        let sweep = sweep_at(self.ms);
        let (green, bright) = (theme::xterm(84), theme::xterm(120));
        let dw = 2 * w;
        for cy in 0..h {
            for cx in 0..w {
                let (mut bits, mut n) = (0u16, 0.0f32);
                let (mut sr, mut sg, mut sb, mut sk) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                for (dr, dither) in DITHER.iter().enumerate() {
                    for (dc, threshold) in dither.iter().enumerate() {
                        let i = (cy * 4 + dr) * dw + cx * 2 + dc;
                        let ra = c.alpha[i];
                        let (col, k) = if ra > 0.2 {
                            (c.color[i], (ra * 1.4).min(1.0))
                        } else {
                            let r = c.radius[i];
                            if r > c.rmax + 1.0 {
                                continue;
                            }
                            let off = (c.angle[i] - sweep).rem_euclid(TAU);
                            if off >= WEDGE {
                                continue;
                            }
                            let circ = (c.rmax + 0.5 - r).clamp(0.0, 1.0);
                            let t = 1.0 - off / WEDGE;
                            let mut a = t * t * 0.5 * (0.3 + 0.7 * r / c.rmax) * circ;
                            let e = (1.0 - off * r / 1.2).max(0.0);
                            a += (0.95 * circ - a).max(0.0) * e;
                            if a * 1.6 <= *threshold {
                                continue;
                            }
                            (mix(green, bright, e), (a * 1.8).min(1.0))
                        };
                        bits |= BRAILLE[dr][dc];
                        n += 1.0;
                        sr += col.0 as f32;
                        sg += col.1 as f32;
                        sb += col.2 as f32;
                        sk += k;
                    }
                }
                let cell = &mut buf[(area.x + cx as u16, area.y + cy as u16)];
                if n == 0.0 {
                    cell.set_char(' ').set_fg(rgb(BG)).set_bg(rgb(BG));
                } else {
                    let avg = ((sr / n) as u8, (sg / n) as u8, (sb / n) as u8);
                    let ch = char::from_u32(0x2800 + bits as u32).unwrap_or(' ');
                    cell.set_char(ch)
                        .set_fg(rgb(mix(BG, avg, (sk / n).max(0.2))))
                        .set_bg(rgb(BG));
                }
            }
        }
        self.points_layer(area, buf, sweep);
    }
}

impl Scope<'_> {
    /// Soft halos, glyphs with the sweep afterglow, chevrons around the selection.
    fn points_layer(&self, area: Rect, buf: &mut Buffer, sweep: f32) {
        let blink = 0.5 + 0.5 * (self.ms as f32 * PI / 600.0).sin();
        let mut order: Vec<&Placed> = self.placed.iter().collect();
        order.sort_by_key(|p| Some(p.idx) == self.selected);
        for placed in order {
            let p = &self.points[placed.idx];
            let (col, row) = (placed.col as i32, placed.row as i32);
            let maths = PI / 2.0 - p.angle as f32;
            let since = (maths - sweep).rem_euclid(TAU) / TAU * SWEEP_SECS;
            let glow = (1.0 - since / 1.2).max(0.0);
            let base = theme::point_color(p, blink);
            let tone = mix(base, (255, 255, 255), 0.5 * glow);
            if p.phase != "abandoned" {
                for (dx, dy) in [
                    (-1, -1),
                    (0, -1),
                    (1, -1),
                    (-1, 0),
                    (1, 0),
                    (-1, 1),
                    (0, 1),
                    (1, 1),
                ] {
                    let (x, y) = (col + dx, row + dy);
                    if x < 0 || y < 0 || x >= area.width as i32 || y >= area.height as i32 {
                        continue;
                    }
                    let cell = &mut buf[(area.x + x as u16, area.y + y as u16)];
                    if cell.symbol() == " " {
                        let k = if dx != 0 && dy != 0 { 0.08 } else { 0.14 };
                        cell.set_char('\u{28ff}').set_fg(rgb(mix(BG, base, k)));
                    }
                }
            }
            let mut glyph = |x: i32, s: &str, color: Color| {
                let cell = &mut buf[(area.x + x as u16, area.y + row as u16)];
                cell.set_symbol(s).set_fg(color).set_bg(rgb(BG)).modifier = Modifier::BOLD;
            };
            if Some(placed.idx) == self.selected {
                glyph(col - 1, theme::I_RIGHT, Color::White);
                glyph(col + 1, theme::I_LEFT, Color::White);
            }
            glyph(col, theme::icon(p), rgb(tone));
        }
    }
}
