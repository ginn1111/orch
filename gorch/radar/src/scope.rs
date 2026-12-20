//! The radar scope, drawn with colour half-blocks. Every cell holds two square pixels (`▀` with the
//! upper pixel as foreground and the lower one as background), so the disc, rings, sweep and halos are
//! solid anti-aliased colour rather than dot patterns.
//!
//! The static layer (disc, rings, crosshair, centre mark) is rasterised once per size into [`Cache`].
//! Each frame adds the sweep, then the point halos, the selection ring and the Task glyphs.

use std::f32::consts::{PI, TAU};

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier},
    widgets::Widget,
};

use crate::{model::Point, theme};

pub(crate) type Rgb = (u8, u8, u8);

pub const SWEEP_SECS: f32 = 8.0;
pub(crate) const BG: Rgb = (10, 12, 14);
/// Radial fill of the disc, centre to rim.
pub(crate) const DISC_IN: Rgb = (17, 32, 26);
pub(crate) const DISC_OUT: Rgb = (12, 20, 18);
pub(crate) const UPPER_HALF: &str = "\u{2580}";
/// Sweep wedge width: 35 degrees.
pub(crate) const WEDGE: f32 = 0.61;
/// Half width of a ring or crosshair line, in pixels.
pub(crate) const LINE: f32 = 0.32;
pub(crate) const HALO: f32 = 2.6;
pub(crate) const SELECT_RING: f32 = 3.3;

pub(crate) fn rgb(c: Rgb) -> Color {
    Color::Rgb(c.0, c.1, c.2)
}

pub(crate) fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t.clamp(0.0, 1.0)).round() as u8;
    (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
}

/// Static pixel layer plus per-pixel polar coordinates, rebuilt only when the size changes.
/// Pixel `(x, y)` covers column `x` and half `y % 2` of row `y / 2`; its centre is at `(x + 0.5, y + 0.5)`.
#[derive(Default)]
pub struct Cache {
    pub w: usize,
    pub h: usize,
    pub rmax: f32,
    pub cx: f32,
    pub cy: f32,
    base: Vec<Rgb>,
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
        let (pw, ph) = (w, 2 * h);
        let n = pw * ph;
        self.radius.clear();
        self.radius.resize(n, 0.0);
        self.angle.clear();
        self.angle.resize(n, 0.0);
        self.base.clear();
        self.base.resize(n, BG);
        // Centre on a pixel centre so the axes are one pixel wide.
        let (cx, cy) = (pw as f32 / 2.0 - 0.5, ph as f32 / 2.0 - 0.5);
        (self.cx, self.cy) = (cx, cy);
        self.rmax = (w as f32 / 2.0 - 2.0).min(h as f32 - 1.0).max(1.0);
        let step = self.rmax / 5.0;
        // Rings from the centre out, then the crosshair and the centre mark.
        let layers = [246, 244, 242, 241, 240, 238, 84].map(theme::xterm);
        for y in 0..ph {
            for x in 0..pw {
                let i = y * pw + x;
                let (dx, dy) = (x as f32 + 0.5 - cx, cy - (y as f32 + 0.5));
                let r = (dx * dx + dy * dy).sqrt();
                self.radius[i] = r;
                self.angle[i] = dy.atan2(dx);
                // 4x4 supersampling: disc coverage and line coverage per layer.
                let mut count = [0u8; 7];
                let mut disc = 0u8;
                for sj in 0..4 {
                    for si in 0..4 {
                        let px = x as f32 + (si as f32 + 0.5) / 4.0 - cx;
                        let py = cy - (y as f32 + (sj as f32 + 0.5) / 4.0);
                        let r = (px * px + py * py).sqrt();
                        if r <= self.rmax {
                            disc += 1;
                        }
                        let k = (r / step).round() as i32;
                        if r <= 0.9 || (r - 2.2).abs() <= LINE {
                            count[6] += 1;
                        } else if (1..=5).contains(&k) && (r - step * k as f32).abs() <= LINE {
                            count[(k - 1) as usize] += 1;
                        } else if r <= self.rmax && (px.abs() <= LINE || py.abs() <= LINE) {
                            count[5] += 1;
                        }
                    }
                }
                let fill = mix(DISC_IN, DISC_OUT, r / self.rmax);
                let under = mix(BG, fill, disc as f32 / 16.0);
                let (best, &most) = count
                    .iter()
                    .enumerate()
                    .max_by_key(|&(_, c)| *c)
                    .unwrap_or((0, &0));
                self.base[i] = mix(under, layers[best], (most as f32 / 16.0 * 1.5).min(1.0));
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
        let (green, bright) = (theme::xterm(84), theme::xterm(157));
        let pixel = |i: usize| -> Rgb {
            let base = c.base[i];
            let r = c.radius[i];
            if r > c.rmax + 0.5 {
                return base;
            }
            let off = (c.angle[i] - sweep).rem_euclid(TAU);
            if off >= WEDGE {
                return base;
            }
            let circ = (c.rmax + 0.5 - r).clamp(0.0, 1.0);
            let t = 1.0 - off / WEDGE;
            let trail = t * t * 0.4 * (0.3 + 0.7 * r / c.rmax) * circ;
            // Leading edge: about one pixel wide at every radius.
            let edge = (1.0 - off * r / 1.1).max(0.0) * circ;
            let tinted = mix(base, green, trail);
            mix(tinted, mix(green, bright, edge), edge * 0.9)
        };
        for cy in 0..h {
            for cx in 0..w {
                let top = pixel(2 * cy * w + cx);
                let bottom = pixel((2 * cy + 1) * w + cx);
                buf[(area.x + cx as u16, area.y + cy as u16)]
                    .set_symbol(UPPER_HALF)
                    .set_fg(rgb(top))
                    .set_bg(rgb(bottom));
            }
        }
        self.points_layer(area, buf, sweep);
    }
}

/// Blend `color` into one pixel of an already drawn half-block cell.
pub(crate) fn tint(buf: &mut Buffer, area: Rect, x: i32, y: i32, color: Rgb, k: f32) {
    if x < 0 || y < 0 || x >= area.width as i32 || y >= 2 * area.height as i32 || k <= 0.0 {
        return;
    }
    let cell = &mut buf[(area.x + x as u16, area.y + (y / 2) as u16)];
    if cell.symbol() != UPPER_HALF {
        return;
    }
    let slot = if y % 2 == 0 { cell.fg } else { cell.bg };
    let Color::Rgb(r, g, b) = slot else { return };
    let out = rgb(mix((r, g, b), color, k));
    if y % 2 == 0 {
        cell.set_fg(out);
    } else {
        cell.set_bg(out);
    }
}

impl Scope<'_> {
    /// Soft halos brightened by the sweep afterglow, a ring and chevrons around the selection, glyphs.
    fn points_layer(&self, area: Rect, buf: &mut Buffer, sweep: f32) {
        let mut order: Vec<&Placed> = self.placed.iter().collect();
        order.sort_by_key(|p| Some(p.idx) == self.selected);
        for placed in &order {
            let p = &self.points[placed.idx];
            if p.phase == "abandoned" {
                continue;
            }
            let selected = Some(placed.idx) == self.selected;
            let maths = PI / 2.0 - p.angle as f32;
            let since = (maths - sweep).rem_euclid(TAU) / TAU * SWEEP_SECS;
            let glow = (1.0 - since / 1.2).max(0.0);
            let tone = theme::tone_rgb(p, self.ms);
            let (pcx, pcy) = (placed.col as f32 + 0.5, placed.row as f32 * 2.0 + 1.0);
            let reach = if selected { SELECT_RING + 1.0 } else { HALO };
            let (x0, x1) = ((pcx - reach).floor() as i32, (pcx + reach).ceil() as i32);
            let (y0, y1) = ((pcy - reach).floor() as i32, (pcy + reach).ceil() as i32);
            for y in y0..=y1 {
                for x in x0..=x1 {
                    let (dx, dy) = (x as f32 + 0.5 - pcx, y as f32 + 0.5 - pcy);
                    let d = (dx * dx + dy * dy).sqrt();
                    let halo = (1.0 - d / HALO).max(0.0);
                    tint(buf, area, x, y, tone, halo * halo * (0.45 + 0.4 * glow));
                    if selected {
                        let ring = (1.0 - (d - SELECT_RING).abs() / 0.7).max(0.0);
                        tint(buf, area, x, y, (235, 235, 235), ring * 0.75);
                    }
                }
            }
        }
        for placed in order {
            let p = &self.points[placed.idx];
            let maths = PI / 2.0 - p.angle as f32;
            let since = (maths - sweep).rem_euclid(TAU) / TAU * SWEEP_SECS;
            let glow = (1.0 - since / 1.2).max(0.0);
            let tone = mix(theme::tone_rgb(p, self.ms), (255, 255, 255), 0.5 * glow);
            let row = area.y + placed.row;
            let mut glyph = |x: u16, s: &str, color: Rgb| {
                let cell = &mut buf[(area.x + x, row)];
                // Behind a glyph the cell shows one colour: the average of its two pixels.
                let under = match (cell.fg, cell.bg) {
                    (Color::Rgb(a, b, c), Color::Rgb(d, e, f)) => mix((a, b, c), (d, e, f), 0.5),
                    _ => BG,
                };
                cell.set_symbol(s).set_fg(rgb(color)).set_bg(rgb(under)).modifier =
                    Modifier::BOLD;
            };
            if Some(placed.idx) == self.selected {
                glyph(placed.col - 1, theme::I_RIGHT, (255, 255, 255));
                glyph(placed.col + 1, theme::I_LEFT, (255, 255, 255));
            }
            glyph(placed.col, theme::icon(p), tone);
        }
    }
}
