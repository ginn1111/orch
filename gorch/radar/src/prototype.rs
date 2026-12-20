//! PROTOTYPE — throwaway, lives on branch `prototype/radar-ui`. NOT production code.
//!
//! Question: what should the redesigned radar look like? Four views on the one renderer, switched
//! by `[` / `]` (start one with GORCH_RADAR_VARIANT=0..3). `a` fakes the all-clear state.
//!   0 Current            the shipped UI, for comparison
//!   1 A · Scope + Strip  the design agreed in the grilling: calm radar left, attention strip right
//!   2 B · Triage console attention cards first, the radar only as a small inset
//!   3 C · Callout scope  the radar is the hero again; attention Tasks get callouts in the gutters
//! Every variant uses the new scope: Spec sectors, stage-tinted rings, a sweep that turns once per poll.
//! Once a variant wins, rewrite it properly in ui.rs / scope.rs and delete this module.

use std::cmp::Reverse;
use std::f32::consts::{PI, TAU};

use ratatui::{
    buffer::Buffer,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Clear, Paragraph},
    Frame,
};

use crate::{
    app::App,
    model::{format_elapsed, parse_iso_ms, Point},
    scope::{self, mix, rgb, tint, Placed, Rgb, BG, DISC_IN, DISC_OUT, HALO, LINE, SELECT_RING, UPPER_HALF, WEDGE},
    theme::*,
    ui,
};

pub const VARIANTS: [&str; 4] = ["Current", "A · Scope + Strip", "B · Triage console", "C · Callout scope"];
const STALE_MS: i64 = 20 * 60_000;
const SEL_BG: u8 = 236;

pub fn initial() -> usize {
    std::env::var("GORCH_RADAR_VARIANT")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&v: &usize| v < VARIANTS.len())
        .unwrap_or(1)
}

// ---------- attention model ----------

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Why {
    Blocked,
    Held,
    Loop,
    Stale,
}

impl Why {
    fn label(self) -> &'static str {
        match self {
            Why::Blocked => "BLOCKED",
            Why::Held => "HELD",
            Why::Loop => "LOOP MAX",
            Why::Stale => "STALE",
        }
    }
    fn color(self) -> u8 {
        match self {
            Why::Blocked => RED,
            Why::Held => 214,
            Why::Loop => 221,
            Why::Stale => 209,
        }
    }
}

fn elapsed(p: &Point, epoch: i64) -> Option<i64> {
    p.step.as_ref()?.started_at.as_deref().and_then(parse_iso_ms).map(|t| epoch - t)
}

fn age(p: &Point, epoch: i64) -> String {
    elapsed(p, epoch).map(format_elapsed).unwrap_or_default()
}

pub fn why(p: &Point, epoch: i64, fake_clear: bool) -> Option<Why> {
    if fake_clear || matches!(p.phase.as_str(), "abandoned" | "merged") {
        None
    } else if p.blocked {
        Some(Why::Blocked)
    } else if p.held {
        Some(Why::Held)
    } else if p.limit.is_some_and(|l| l > 0 && p.loops >= l) {
        Some(Why::Loop)
    } else if elapsed(p, epoch).is_some_and(|e| e > STALE_MS) {
        Some(Why::Stale)
    } else {
        None
    }
}

/// Strip order: the headline Tasks first (attention by urgency, or running steps when all clear),
/// then everything else by key. Returns (order, headline count, all clear).
pub fn order(points: &[Point], epoch: i64, fake_clear: bool) -> (Vec<usize>, usize, bool) {
    let mut head: Vec<usize> = (0..points.len())
        .filter(|&i| why(&points[i], epoch, fake_clear).is_some())
        .collect();
    let clear = head.is_empty();
    if clear {
        head = (0..points.len())
            .filter(|&i| points[i].step.is_some() && !matches!(points[i].phase.as_str(), "merged" | "abandoned"))
            .collect();
    }
    head.sort_by_key(|&i| (why(&points[i], epoch, fake_clear), Reverse(elapsed(&points[i], epoch).unwrap_or(0))));
    let n = head.len();
    let rest: Vec<usize> = (0..points.len()).filter(|i| !head.contains(i)).collect();
    head.extend(rest);
    (head, n, clear)
}

/// With the fake all-clear on, every attention flag is wiped so the scope stops pulsing too.
fn view(points: &[Point], fake_clear: bool) -> Vec<Point> {
    let mut v = points.to_vec();
    if fake_clear {
        for p in &mut v {
            p.blocked = false;
            p.block = None;
            p.held = false;
            if let Some(l) = p.limit {
                p.loops = p.loops.min(l.saturating_sub(1));
            }
        }
    }
    v
}

fn step_text(p: &Point) -> String {
    p.step
        .as_ref()
        .map(|s| format!("{} {} #{}", s.agent, s.role, s.attempt.unwrap_or(1)))
        .unwrap_or_default()
}

fn reason(p: &Point, w: Why, epoch: i64) -> String {
    match w {
        Why::Blocked => p
            .block
            .as_ref()
            .map(|b| if b.kind.is_empty() { b.summary.clone() } else { format!("{}: {}", b.kind, b.summary) })
            .unwrap_or_else(|| "decision pending".into()),
        Why::Held => format!("held · {}", p.title.clone().unwrap_or_default()),
        Why::Loop => format!("review loop {}/{} · the next failure escalates", p.loops, p.limit.unwrap_or(0)),
        Why::Stale => format!("{} · running {}", step_text(p), age(p, epoch)),
    }
}

// ---------- shared chrome ----------

fn period_ms(app: &App) -> u64 {
    let s = if app.snap.poll_secs > 0 { app.snap.poll_secs } else { 20 };
    s as u64 * 1000
}

fn section(text: String, color: u8, width: usize) -> Line<'static> {
    let used = text.chars().count() + 1;
    Line::from(vec![
        Span::styled(text, bold(color)),
        Span::raw(" "),
        Span::styled("\u{2500}".repeat(width.saturating_sub(used)), fg(RULE)),
    ])
}

fn header(f: &mut Frame, app: &App, pts: &[Point], area: Rect, n: usize, clear: bool) {
    let mut spans = vec![
        Span::styled(
            format!(" {I_RADAR} gorch radar "),
            Style::new().fg(c(16)).bg(c(84)).add_modifier(Modifier::BOLD),
        ),
        Span::styled(format!("  {} Tasks  ", pts.len()), fg(250)),
    ];
    if clear {
        spans.push(Span::styled("\u{2713} all clear", bold(84)));
    } else {
        spans.push(Span::styled(format!("\u{25cf} {n} need you"), bold(RED)));
    }
    let p = period_ms(app);
    let left = (p - app.clock.anim_ms % p).div_ceil(1000);
    let right = if app.snap.preview {
        format!("PREVIEW · next poll {left}s ")
    } else {
        format!("{} ", app.snap.status)
    };
    let bg = Style::new().bg(c(236));
    f.render_widget(Paragraph::new(Line::from(spans)).style(bg), area);
    f.render_widget(
        Paragraph::new(Line::from(Span::styled(right, fg(245)))).alignment(ratatui::layout::Alignment::Right),
        area,
    );
}

fn counts(pts: &[Point]) -> [usize; 6] {
    let mut n = [0usize; 6];
    for p in pts.iter().filter(|p| p.phase != "abandoned") {
        n[if p.blocked { 5 } else { stage(p) }] += 1;
    }
    n
}

fn count_bar(pts: &[Point]) -> Line<'static> {
    let n = counts(pts);
    let mut spans = vec![Span::raw(" ")];
    for (i, (name, icon, color)) in STAGES.iter().enumerate() {
        let off = n[i] == 0;
        spans.push(Span::styled(format!("{icon} "), fg(if off { RULE } else { *color })));
        spans.push(Span::styled(format!("{name} "), fg(if off { RULE } else { 245 })));
        spans.push(Span::styled(format!("{}    ", n[i]), if off { fg(RULE) } else { bold(255) }));
    }
    Line::from(spans)
}

fn keys(items: &[(&str, &str)]) -> Line<'static> {
    let mut spans = vec![Span::raw(" ")];
    for (key, label) in items {
        spans.push(Span::styled(format!(" {key} "), fg(255).bg(c(238))));
        spans.push(Span::styled(format!(" {label}  "), fg(245)));
    }
    Line::from(spans)
}

const KEYS: [(&str, &str); 5] = [("\u{2191}\u{2193}", "strip"), ("\u{2190}\u{2192}", "scope"), ("Enter", "focus"), ("a", "fake all-clear"), ("q", "quit")];

/// The floating variant switcher. Prototype chrome, deliberately loud so it never reads as design.
pub fn switcher(f: &mut Frame, app: &App) {
    let area = f.area();
    let text = format!(
        " [ \u{25c0}   {}   {}/{}   \u{25b6} ]   a: {} ",
        VARIANTS[app.variant],
        app.variant + 1,
        VARIANTS.len(),
        if app.fake_clear { "all-clear ON" } else { "fake all-clear" }
    );
    let w = (text.chars().count() as u16).min(area.width);
    let r = Rect::new(area.x + (area.width - w) / 2, area.bottom() - 1, w, 1);
    f.render_widget(Clear, r);
    f.render_widget(
        Paragraph::new(text).style(Style::new().fg(c(16)).bg(c(213)).add_modifier(Modifier::BOLD)),
        r,
    );
}

fn sel_style(line: Line<'static>, selected: bool) -> Line<'static> {
    if selected {
        line.style(Style::new().bg(c(SEL_BG)))
    } else {
        line
    }
}

fn marker(selected: bool, t: Color) -> Span<'static> {
    Span::styled(if selected { "\u{258c} " } else { "  " }, Style::new().fg(t))
}

// ---------- the new scope ----------

/// Static layer of the restyled scope: stage-tinted rings, Spec sector dividers, no crosshair.
#[derive(Default)]
pub struct Cache2 {
    w: usize,
    h: usize,
    n: usize,
    rmax: f32,
    base: Vec<Rgb>,
    radius: Vec<f32>,
    angle: Vec<f32>,
}

impl Cache2 {
    fn resize(&mut self, w: usize, h: usize, sectors: usize) {
        if (self.w, self.h, self.n) == (w, h, sectors) && !self.base.is_empty() {
            return;
        }
        (self.w, self.h, self.n) = (w, h, sectors);
        let (pw, ph) = (w, 2 * h);
        let n = pw * ph;
        self.radius = vec![0.0; n];
        self.angle = vec![0.0; n];
        self.base = vec![BG; n];
        let (cx, cy) = (pw as f32 / 2.0 - 0.5, ph as f32 / 2.0 - 0.5);
        self.rmax = (w as f32 / 2.0 - 2.0).min(h as f32 - 1.0).max(1.0);
        let step = self.rmax / 5.0;
        // Ring k (1 merged .. 5 waiting) takes a muted tint of its stage colour.
        let mut layers = [BG; 7];
        for k in 1..=5 {
            layers[k - 1] = mix(xterm(239), xterm(STAGES[5 - k].2), 0.5);
        }
        layers[5] = mix(xterm(236), xterm(84), 0.18);
        layers[6] = xterm(84);
        let bounds: Vec<(f32, f32)> = (0..sectors)
            .map(|s| {
                let b = TAU * s as f32 / sectors as f32;
                (b.sin(), b.cos())
            })
            .collect();
        for y in 0..ph {
            for x in 0..pw {
                let i = y * pw + x;
                let (dx, dy) = (x as f32 + 0.5 - cx, cy - (y as f32 + 0.5));
                let r = (dx * dx + dy * dy).sqrt();
                self.radius[i] = r;
                self.angle[i] = dy.atan2(dx);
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
                        if r <= 0.8 {
                            count[6] += 1;
                        } else if (1..=5).contains(&k) && (r - step * k as f32).abs() <= LINE {
                            count[(k - 1) as usize] += 1;
                        } else if sectors > 1 && r > 2.5 && r <= self.rmax {
                            let on = bounds.iter().any(|&(s, c)| {
                                px * s + py * c > 0.0 && (px * c - py * s).abs() <= LINE * 0.8
                            });
                            if on {
                                count[5] += 1;
                            }
                        }
                    }
                }
                let fill = mix(DISC_IN, DISC_OUT, r / self.rmax);
                let under = mix(BG, fill, disc as f32 / 16.0);
                let (best, &most) = count.iter().enumerate().max_by_key(|&(_, c)| *c).unwrap_or((0, &0));
                self.base[i] = mix(under, layers[best], (most as f32 / 16.0 * 1.5).min(1.0));
            }
        }
    }
}

/// Disc, sweep and the poll ping. `ping` runs 0..1 over the first 0.7s after a poll lands.
fn paint(c: &Cache2, area: Rect, buf: &mut Buffer, sweep: f32, ping: f32) {
    let (w, h) = (area.width as usize, area.height as usize);
    if (c.w, c.h) != (w, h) {
        return;
    }
    let (green, bright) = (xterm(84), xterm(157));
    let pixel = |i: usize| -> Rgb {
        let mut out = c.base[i];
        let r = c.radius[i];
        if r > c.rmax + 0.5 {
            return out;
        }
        let circ = (c.rmax + 0.5 - r).clamp(0.0, 1.0);
        if ping < 1.0 {
            let front = ping * c.rmax;
            let k = (1.0 - (r - front).abs() / 1.6).max(0.0) * (1.0 - ping);
            out = mix(out, bright, k * 0.45 * circ);
        }
        let off = (c.angle[i] - sweep).rem_euclid(TAU);
        if off < WEDGE {
            let t = 1.0 - off / WEDGE;
            let trail = t * t * 0.2 * (0.3 + 0.7 * r / c.rmax) * circ;
            let edge = (1.0 - off * r / 1.1).max(0.0) * circ;
            out = mix(out, green, trail);
            out = mix(out, mix(green, bright, edge), edge * 0.5);
        }
        out
    };
    for cy in 0..h {
        for cx in 0..w {
            let (top, bottom) = (pixel(2 * cy * w + cx), pixel((2 * cy + 1) * w + cx));
            buf[(area.x + cx as u16, area.y + cy as u16)]
                .set_symbol(UPPER_HALF)
                .set_fg(rgb(top))
                .set_bg(rgb(bottom));
        }
    }
}

/// Write one glyph over a cell, keeping the averaged scope colour behind it.
fn put(buf: &mut Buffer, x: i32, y: i32, s: &str, color: Rgb, bold: bool, darken: f32) {
    let a = *buf.area();
    if x < a.x as i32 || y < a.y as i32 || x >= a.right() as i32 || y >= a.bottom() as i32 {
        return;
    }
    let cell = &mut buf[(x as u16, y as u16)];
    let under = match (cell.fg, cell.bg) {
        (Color::Rgb(a, b, c), Color::Rgb(d, e, f)) if cell.symbol() == UPPER_HALF => mix((a, b, c), (d, e, f), 0.5),
        (_, Color::Rgb(d, e, f)) => (d, e, f),
        _ => BG,
    };
    cell.set_symbol(s).set_fg(rgb(color)).set_bg(rgb(mix(under, (0, 0, 0), darken)));
    cell.modifier = if bold { Modifier::BOLD } else { Modifier::empty() };
}

fn put_text(buf: &mut Buffer, x: i32, y: i32, s: &str, color: Rgb, bold: bool, darken: f32) {
    let mut tmp = [0u8; 4];
    for (k, ch) in s.chars().enumerate() {
        put(buf, x + k as i32, y, ch.encode_utf8(&mut tmp), color, bold, darken);
    }
}

fn specs(pts: &[Point]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for p in pts {
        let s = ui::spec_of(&p.key);
        if out.last().map(String::as_str) != Some(s) {
            out.push(s.to_string());
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn points_layer(buf: &mut Buffer, area: Rect, pts: &[Point], placed: &[Placed], selected: Option<usize>, ms: u64, sweep: f32, period: f32) {
    let mut order: Vec<&Placed> = placed.iter().collect();
    order.sort_by_key(|p| Some(p.idx) == selected);
    let glow_of = |p: &Point| {
        let maths = PI / 2.0 - p.angle as f32;
        let since = (maths - sweep).rem_euclid(TAU) / TAU * period;
        (1.0 - since / 1.2).max(0.0)
    };
    for pl in &order {
        let p = &pts[pl.idx];
        if p.phase == "abandoned" {
            continue;
        }
        let selected = Some(pl.idx) == selected;
        let glow = glow_of(p);
        let t = tone_rgb(p, ms);
        let (pcx, pcy) = (pl.col as f32 + 0.5, pl.row as f32 * 2.0 + 1.0);
        let reach = if selected { SELECT_RING + 1.0 } else { HALO };
        for y in (pcy - reach).floor() as i32..=(pcy + reach).ceil() as i32 {
            for x in (pcx - reach).floor() as i32..=(pcx + reach).ceil() as i32 {
                let (dx, dy) = (x as f32 + 0.5 - pcx, y as f32 + 0.5 - pcy);
                let d = (dx * dx + dy * dy).sqrt();
                let halo = (1.0 - d / HALO).max(0.0);
                tint(buf, area, x, y, t, halo * halo * (0.45 + 0.4 * glow));
                if selected {
                    let ring = (1.0 - (d - SELECT_RING).abs() / 0.7).max(0.0);
                    tint(buf, area, x, y, (235, 235, 235), ring * 0.75);
                }
            }
        }
    }
    for pl in order {
        let p = &pts[pl.idx];
        let t = mix(tone_rgb(p, ms), (255, 255, 255), 0.5 * glow_of(p));
        let (x, y) = ((area.x + pl.col) as i32, (area.y + pl.row) as i32);
        if Some(pl.idx) == selected {
            put(buf, x - 1, y, I_RIGHT, (255, 255, 255), true, 0.0);
            put(buf, x + 1, y, I_LEFT, (255, 255, 255), true, 0.0);
        }
        put(buf, x, y, icon(p), t, true, 0.0);
    }
}

/// Spec names just outside the rim, at the middle of each sector.
fn spec_labels(buf: &mut Buffer, outer: Rect, disc: Rect, rmax: f32, names: &[String]) {
    let n = names.len();
    if n < 2 {
        return;
    }
    let (cx, cy) = (disc.width as f32 / 2.0, disc.height as f32);
    for (s, name) in names.iter().enumerate() {
        let m = TAU * (s as f32 + 0.5) / n as f32;
        let px = cx + (rmax + 2.0) * m.sin();
        let py = cy - (rmax + 1.5) * m.cos();
        let col = disc.x as i32 + px.floor() as i32;
        let row = (disc.y as i32 + (py / 2.0).floor() as i32).clamp(outer.y as i32, outer.bottom() as i32 - 1);
        let label = format!("{I_SPEC} {name}");
        let len = label.chars().count() as i32;
        let x = if m.sin() > 0.3 {
            col
        } else if m.sin() < -0.3 {
            col - len
        } else {
            col - len / 2
        };
        let x = x.clamp(outer.x as i32, outer.right() as i32 - len);
        put_text(buf, x, row, &label, xterm(108), false, 0.0);
    }
}

/// The restyled scope. `mini` draws the disc even when the Tasks cannot all be placed.
fn scope2(f: &mut Frame, app: &mut App, pts: &[Point], outer: Rect, labels: &[(usize, u8)], mini: bool) -> Option<(Rect, Vec<Placed>)> {
    let disc = Rect {
        x: outer.x + 1,
        y: outer.y + 1,
        width: outer.width.saturating_sub(2),
        height: outer.height.saturating_sub(2),
    };
    if disc.width < 8 || disc.height < 4 {
        return None;
    }
    app.scope.resize(disc.width as usize, disc.height as usize);
    let placed = scope::place(pts, &app.scope);
    if placed.is_none() && !mini {
        ui::board_panel(f, app, outer);
        return None;
    }
    let names = specs(pts);
    app.scope2.resize(disc.width as usize, disc.height as usize, names.len());
    let period = period_ms(app);
    let ms = app.clock.anim_ms;
    let sweep = PI / 2.0 - (ms % period) as f32 / period as f32 * TAU;
    let ping = (ms % period) as f32 / 700.0;
    let selected = app.index();
    let buf = f.buffer_mut();
    paint(&app.scope2, disc, buf, sweep, ping);
    if !mini {
        spec_labels(buf, outer, disc, app.scope2.rmax, &names);
    }
    let placed = placed?;
    points_layer(buf, disc, pts, &placed, selected, ms, sweep, period as f32 / 1000.0);
    for &(idx, color) in labels {
        let Some(pl) = placed.iter().find(|p| p.idx == idx) else { continue };
        let name = format!(" {} ", ui::name_of(&pts[idx].key));
        let len = name.chars().count() as i32;
        let mut x = (disc.x + pl.col) as i32 + 2;
        if x + len > disc.right() as i32 {
            x = (disc.x + pl.col) as i32 - 1 - len;
        }
        put_text(buf, x, (disc.y + pl.row) as i32, &name, xterm(color), true, 0.55);
    }
    for p in &placed {
        app.hits.push((Rect::new(disc.x + p.col - 1, disc.y + p.row, 3, 1), p.idx));
    }
    Some((disc, placed))
}

// ---------- entry ----------

pub fn draw(f: &mut Frame, app: &mut App) {
    let pts = view(&app.snap.points, app.fake_clear);
    match app.variant {
        1 => draw_a(f, app, &pts),
        2 => draw_b(f, app, &pts),
        _ => draw_c(f, app, &pts),
    }
    switcher(f, app);
}

fn frame_rows(area: Rect) -> [Rect; 5] {
    Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area)
}

fn attention_labels(pts: &[Point], order: &[usize], n: usize, clear: bool, epoch: i64, fake: bool) -> Vec<(usize, u8)> {
    if clear {
        return vec![];
    }
    order[..n]
        .iter()
        .map(|&i| (i, why(&pts[i], epoch, fake).map_or(252, Why::color)))
        .collect()
}

// ---------- A: Scope + Strip ----------

fn head_item(p: &Point, w: Option<Why>, selected: bool, width: usize, ms: u64, epoch: i64) -> Vec<Line<'static>> {
    let t = tone(p, ms);
    let (tag, tag_c) = match w {
        Some(w) => (w.label().to_string(), c(w.color())),
        None => (p.step.as_ref().map(|s| s.role.to_uppercase()).unwrap_or_default(), t),
    };
    let a = age(p, epoch);
    let right = if a.is_empty() || w.is_some_and(|w| w != Why::Stale) { format!(" {tag} ") } else { format!(" {tag} {a} ") };
    let key_w = width.saturating_sub(4 + right.chars().count());
    let l1 = Line::from(vec![
        marker(selected, t),
        Span::styled(format!("{} ", icon(p)), Style::new().fg(t)),
        Span::styled(ui::fit(&p.key, key_w), bold(if selected { 255 } else { 252 })),
        Span::styled(right, Style::new().fg(tag_c).add_modifier(Modifier::BOLD)),
    ]);
    let text = match w {
        None => format!("{} · {}", step_text(p), p.title.clone().unwrap_or_default()),
        Some(w) => reason(p, w, epoch),
    };
    let l2 = Line::from(vec![
        marker(selected, t),
        Span::raw("  "),
        Span::styled(ui::fit(&text, width.saturating_sub(4)), fg(if w == Some(Why::Blocked) { 210 } else { 245 })),
    ]);
    vec![sel_style(l1, selected), sel_style(l2, selected)]
}

fn other_line(p: &Point, selected: bool, width: usize, ms: u64) -> Line<'static> {
    let t = tone(p, ms);
    let name = if p.phase == "abandoned" { "gone" } else { STAGES[stage(p)].0 };
    sel_style(
        Line::from(vec![
            marker(selected, t),
            Span::styled(format!("{} ", icon(p)), Style::new().fg(t)),
            Span::styled(ui::fit(&p.key, width.saturating_sub(12)), fg(if selected { 255 } else { 245 })),
            Span::styled(ui::fit(name, 8), Style::new().fg(t)),
        ]),
        selected,
    )
}

fn detail_lines(p: &Point, width: usize, ms: u64, epoch: i64) -> Vec<Line<'static>> {
    let t = tone(p, ms);
    let mut v = vec![
        section("selected".into(), 245, width),
        Line::from(vec![
            Span::styled(format!("{} ", icon(p)), Style::new().fg(t)),
            Span::styled(p.key.clone(), bold(255)),
            Span::raw(" "),
            ui::badge(&p.phase.to_uppercase(), t),
        ]),
    ];
    if let Some(title) = &p.title {
        v.push(Line::from(Span::styled(ui::fit(title, width), fg(252))));
    }
    let (s, col) = ui::status_text(p, epoch);
    let mut facts = vec![s];
    if let Some(l) = p.limit {
        facts.push(format!("loop {}/{l}", p.loops));
    }
    if !p.deps.is_empty() {
        facts.push(format!("deps {}", p.deps.join(", ")));
    }
    v.push(Line::from(Span::styled(ui::fit(&facts.join(" · "), width), fg(col))));
    v
}

#[allow(clippy::too_many_arguments)]
fn strip_a(f: &mut Frame, app: &mut App, pts: &[Point], area: Rect, order: &[usize], n: usize, clear: bool) {
    let (w, h) = (area.width as usize, area.height as usize);
    let (epoch, ms, fake) = (app.clock.epoch_ms, app.clock.anim_ms, app.fake_clear);
    let sel = app.index();
    let mut rows: Vec<(Line<'static>, Option<usize>)> = vec![];
    let title = if clear { format!("\u{2713} ALL CLEAR · in flight {n}") } else { format!("\u{25cf} NEEDS YOU  {n}") };
    rows.push((section(title, if clear { 84 } else { RED }, w), None));
    for &i in &order[..n] {
        for l in head_item(&pts[i], why(&pts[i], epoch, fake), sel == Some(i), w, ms, epoch) {
            rows.push((l, Some(i)));
        }
    }
    if n == 0 {
        rows.push((Line::from(Span::styled("  nothing running", fg(245))), None));
    }
    let detail = sel.map(|i| detail_lines(&pts[i], w, ms, epoch)).unwrap_or_default();
    let room = h.saturating_sub(rows.len() + detail.len() + 1);
    if room >= 3 && order.len() > n {
        rows.push((Line::raw(""), None));
        rows.push((section("everything else".into(), 245, w), None));
        for &i in order[n..].iter().take(room - 2) {
            rows.push((other_line(&pts[i], sel == Some(i), w, ms), Some(i)));
        }
    }
    rows.push((Line::raw(""), None));
    rows.extend(detail.into_iter().map(|l| (l, None)));
    rows.truncate(h);
    for (k, (_, hit)) in rows.iter().enumerate() {
        if let Some(i) = hit {
            app.hits.push((Rect::new(area.x, area.y + k as u16, area.width, 1), *i));
        }
    }
    f.render_widget(Paragraph::new(rows.into_iter().map(|(l, _)| l).collect::<Vec<_>>()), area);
}

fn draw_a(f: &mut Frame, app: &mut App, pts: &[Point]) {
    let (epoch, fake) = (app.clock.epoch_ms, app.fake_clear);
    let (order, n, clear) = order(pts, epoch, fake);
    let [head, body, bar, key, _pill] = frame_rows(f.area());
    header(f, app, pts, head, n, clear);
    let labels = attention_labels(pts, &order, n, clear, epoch, fake);
    if body.width >= 100 {
        let sw = (body.height * 2 + 8).min(body.width * 58 / 100);
        let [s, _, st] = Layout::horizontal([Constraint::Length(sw), Constraint::Length(2), Constraint::Min(30)]).areas(body);
        scope2(f, app, pts, s, &labels, false);
        strip_a(f, app, pts, st, &order, n, clear);
    } else {
        let need = (1 + 2 * n.max(1) + 5) as u16;
        let sh = if body.height < 16 { body.height } else { need.min(body.height / 2) };
        let [st, s] = Layout::vertical([Constraint::Length(sh), Constraint::Min(0)]).areas(body);
        strip_a(f, app, pts, Rect { x: st.x + 1, width: st.width.saturating_sub(2), ..st }, &order, n, clear);
        if s.height >= 8 {
            scope2(f, app, pts, s, &labels, false);
        }
    }
    f.render_widget(Paragraph::new(count_bar(pts)), bar);
    f.render_widget(Paragraph::new(keys(&KEYS)), key);
}

// ---------- B: Triage console ----------

fn pipeline(pts: &[Point], width: usize) -> Line<'static> {
    let n = counts(pts);
    let total: usize = n.iter().sum();
    if total == 0 {
        return Line::raw("");
    }
    let nz: Vec<usize> = (0..6).filter(|&i| n[i] > 0).collect();
    let mut widths: Vec<usize> = nz.iter().map(|&i| (n[i] * width / total).max(4)).collect();
    let sum: usize = widths.iter().sum();
    if let Some(last) = widths.last_mut() {
        if sum < width {
            *last += width - sum;
        } else {
            *last = last.saturating_sub(sum - width).max(1);
        }
    }
    Line::from(
        nz.iter()
            .zip(widths)
            .map(|(&i, w)| {
                let (name, icon, col) = STAGES[i];
                Span::styled(
                    ui::fit(&format!(" {icon} {name} {}", n[i]), w),
                    Style::new().fg(c(16)).bg(c(col)).add_modifier(Modifier::BOLD),
                )
            })
            .collect::<Vec<_>>(),
    )
}

fn card(p: &Point, w: Why, selected: bool, width: usize, epoch: i64) -> Vec<Line<'static>> {
    let col = w.color();
    let bar = || Span::styled("\u{258d} ", fg(col));
    let a = age(p, epoch);
    let l1 = Line::from(vec![
        bar(),
        ui::badge(w.label(), c(col)),
        Span::raw(" "),
        Span::styled(p.key.clone(), bold(255)),
        Span::styled(if a.is_empty() { String::new() } else { format!("  {a}") }, fg(245)),
    ]);
    let l2 = Line::from(vec![bar(), Span::styled(ui::fit(&p.title.clone().unwrap_or_default(), width.saturating_sub(2)), fg(252))]);
    let l3 = Line::from(vec![
        bar(),
        Span::styled(ui::fit(&reason(p, w, epoch), width.saturating_sub(2)), fg(if w == Why::Blocked { 210 } else { 245 })),
    ]);
    vec![sel_style(l1, selected), sel_style(l2, selected), sel_style(l3, selected)]
}

fn age_bar(e: i64, cells: usize) -> Vec<Span<'static>> {
    let k = ((e as f64 / STALE_MS as f64).min(1.0) * cells as f64).round() as usize;
    let col = if e > STALE_MS { 209 } else if e * 4 > STALE_MS * 3 { 221 } else { 84 };
    vec![
        Span::styled("\u{25b0}".repeat(k), fg(col)),
        Span::styled("\u{25b1}".repeat(cells - k), fg(RULE)),
    ]
}

fn draw_b(f: &mut Frame, app: &mut App, pts: &[Point]) {
    let (epoch, ms, fake) = (app.clock.epoch_ms, app.clock.anim_ms, app.fake_clear);
    let (order, n, clear) = order(pts, epoch, fake);
    let sel = app.index();
    let area = f.area();
    let [head, pipe, _, body, key] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(2),
    ])
    .areas(area);
    header(f, app, pts, head, n, clear);
    let pipe = Rect { x: pipe.x + 1, width: pipe.width.saturating_sub(2), ..pipe };
    f.render_widget(Paragraph::new(pipeline(pts, pipe.width as usize)), pipe);
    let (main, mini) = if body.width >= 90 {
        let [m, _, r] = Layout::horizontal([Constraint::Min(40), Constraint::Length(2), Constraint::Length(44)]).areas(body);
        (m, Some(Rect { height: r.height.saturating_sub(1).min(22), ..r }))
    } else {
        (body, None)
    };
    let main = Rect { x: main.x + 1, width: main.width.saturating_sub(1), ..main };
    let w = main.width as usize;
    let mut y = main.y;
    let line = |f: &mut Frame, y: &mut u16, l: Line<'static>| {
        if *y < main.bottom() {
            f.render_widget(Paragraph::new(l), Rect::new(main.x, *y, main.width, 1));
        }
        *y += 1;
    };
    let mut hits = vec![];
    if clear {
        line(f, &mut y, section("\u{2713} ALL CLEAR".into(), 84, w));
        line(f, &mut y, Line::from(Span::styled("  Nothing needs you. Agents are working; the radar keeps watch.", fg(245))));
        line(f, &mut y, Line::raw(""));
    } else {
        line(f, &mut y, section(format!("\u{25cf} NEEDS YOU  {n}"), RED, w));
        let cols = if w >= 110 { 2 } else { 1 };
        let cw = (w - (cols - 1) * 2) / cols;
        for (k, &i) in order[..n].iter().enumerate() {
            let (cx, row) = (main.x + ((k % cols) * (cw + 2)) as u16, y + (k / cols * 4) as u16);
            for (j, l) in card(&pts[i], why(&pts[i], epoch, fake).unwrap_or(Why::Stale), sel == Some(i), cw, epoch).into_iter().enumerate() {
                let r = Rect::new(cx, row + j as u16, cw as u16, 1);
                if r.bottom() <= main.bottom() {
                    f.render_widget(Paragraph::new(l), r);
                    hits.push((r, i));
                }
            }
        }
        y += (n.div_ceil(cols) * 4) as u16;
    }
    let flight: Vec<usize> = order
        .iter()
        .copied()
        .filter(|&i| pts[i].step.is_some() && why(&pts[i], epoch, fake).is_none() && pts[i].phase != "merged")
        .collect();
    line(f, &mut y, section(format!("{I_CLOCK} IN FLIGHT  {}", flight.len()), 81, w));
    for &i in &flight {
        let p = &pts[i];
        let t = tone(p, ms);
        let e = elapsed(p, epoch).unwrap_or(0);
        let mut spans = vec![
            marker(sel == Some(i), t),
            Span::styled(format!("{} ", icon(p)), Style::new().fg(t)),
            Span::styled(ui::fit(&p.key, 22), bold(252)),
            Span::styled(ui::fit(&step_text(p), 22), fg(245)),
        ];
        spans.extend(age_bar(e, 10));
        spans.push(Span::styled(format!(" {}", format_elapsed(e)), fg(245)));
        if y < main.bottom() {
            hits.push((Rect::new(main.x, y, main.width, 1), i));
        }
        line(f, &mut y, sel_style(Line::from(spans), sel == Some(i)));
    }
    line(f, &mut y, Line::raw(""));
    let mut quiet: Vec<Span<'static>> = vec![Span::styled("QUIET  ", bold(245))];
    for s in [0usize, 3, 4] {
        let names: Vec<&str> = order
            .iter()
            .filter(|&&i| !pts[i].blocked && stage(&pts[i]) == s && pts[i].step.is_none() && why(&pts[i], epoch, fake).is_none())
            .map(|&i| ui::name_of(&pts[i].key))
            .collect();
        if !names.is_empty() {
            let (name, icon, col) = STAGES[s];
            spans_push(&mut quiet, format!("{icon} {name} "), fg(col));
            spans_push(&mut quiet, format!("{}   ", names.join(", ")), fg(245));
        }
    }
    line(f, &mut y, Line::from(quiet));
    if let Some(r) = mini {
        scope2(f, app, pts, r, &[], true);
        let cap = Rect::new(r.x, r.bottom(), r.width, 1);
        if cap.bottom() <= body.bottom() {
            f.render_widget(Paragraph::new(Line::from(Span::styled("  radar · sweep = next poll", fg(RULE)))), cap);
        }
    }
    app.hits.extend(hits);
    f.render_widget(Paragraph::new(keys(&KEYS)), Rect { height: 1, ..key });
}

fn spans_push(v: &mut Vec<Span<'static>>, s: String, style: Style) {
    v.push(Span::styled(s, style));
}

// ---------- C: Callout scope ----------

fn draw_c(f: &mut Frame, app: &mut App, pts: &[Point]) {
    let (epoch, ms, fake) = (app.clock.epoch_ms, app.clock.anim_ms, app.fake_clear);
    let (order, n, clear) = order(pts, epoch, fake);
    let area = f.area();
    let [head, body, ticker, bar, key, _pill] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);
    header(f, app, pts, head, n, clear);
    let disc_w = body.height * 2 + 8;
    let gutter = (body.width.saturating_sub(disc_w) / 2).min(40);
    let callouts = gutter >= 18;
    let [lg, mid, rg] = if callouts {
        Layout::horizontal([Constraint::Length(gutter), Constraint::Min(10), Constraint::Length(gutter)]).areas(body)
    } else {
        [Rect::default(), body, Rect::default()]
    };
    let labels = if callouts { vec![] } else { attention_labels(pts, &order, n, clear, epoch, fake) };
    if let Some((disc, placed)) = scope2(f, app, pts, mid, &labels, false) {
        if callouts {
            let mut sides: [Vec<(u16, u16, usize)>; 2] = [vec![], vec![]];
            for &i in &order[..n] {
                if let Some(pl) = placed.iter().find(|p| p.idx == i) {
                    let side = usize::from(pl.col >= disc.width / 2);
                    sides[side].push((disc.y + pl.row, disc.x + pl.col, i));
                }
            }
            for (side, items) in sides.iter_mut().enumerate() {
                items.sort();
                let g = if side == 0 { lg } else { rg };
                let mut next = body.y;
                for &(py, px, i) in items.iter() {
                    let by = py.max(next).min(body.bottom().saturating_sub(2));
                    next = by + 3;
                    callout(f, app, pts, g, side, by, (px, py), i, epoch, ms, fake);
                }
            }
        }
    }
    if let Some(p) = app.index().map(|i| &pts[i]) {
        let t = tone(p, ms);
        let (s, col) = ui::status_text(p, epoch);
        let line = Line::from(vec![
            Span::styled(" \u{25b8} ", bold(255)),
            Span::styled(format!("{} ", icon(p)), Style::new().fg(t)),
            Span::styled(p.key.clone(), bold(255)),
            Span::styled(format!("  {}  ", STAGES[stage(p)].0), Style::new().fg(t)),
            Span::styled(s, fg(col)),
            Span::styled(format!("  {}", p.title.clone().unwrap_or_default()), fg(245)),
        ]);
        f.render_widget(Paragraph::new(line), ticker);
    }
    f.render_widget(Paragraph::new(count_bar(pts)), bar);
    f.render_widget(Paragraph::new(keys(&KEYS)), key);
}

#[allow(clippy::too_many_arguments)]
fn callout(f: &mut Frame, app: &mut App, pts: &[Point], g: Rect, side: usize, by: u16, (px, py): (u16, u16), i: usize, epoch: i64, ms: u64, fake: bool) {
    let p = &pts[i];
    let w = why(p, epoch, fake);
    let col = w.map_or_else(|| tone_rgb(p, ms), |w| xterm(w.color()));
    let selected = app.index() == Some(i);
    let tag = w.map_or_else(|| p.step.as_ref().map(|s| s.role.to_uppercase()).unwrap_or_default(), |w| w.label().to_string());
    let text = match w {
        Some(w) => reason(p, w, epoch),
        None => format!("{} · {}", step_text(p), age(p, epoch)),
    };
    let gw = g.width.saturating_sub(2) as usize;
    let l1 = Line::from(vec![
        Span::styled(format!(" {tag} "), Style::new().fg(c(16)).bg(Color::Rgb(col.0, col.1, col.2)).add_modifier(Modifier::BOLD)),
        Span::styled(format!(" {}", ui::fit(ui::name_of(&p.key), gw.saturating_sub(tag.len() + 3))), bold(if selected { 255 } else { 252 })),
    ]);
    let l2 = Line::from(Span::styled(ui::fit(&text, gw), fg(if w == Some(Why::Blocked) { 210 } else { 245 })));
    let bx = Rect::new(g.x + 1, by, g.width.saturating_sub(2), 2);
    let style = if selected { Style::new().bg(c(SEL_BG)) } else { Style::new() };
    let align = if side == 0 { ratatui::layout::Alignment::Right } else { ratatui::layout::Alignment::Left };
    f.render_widget(Paragraph::new(vec![l1, l2]).alignment(align).style(style), bx);
    app.hits.push((bx, i));
    // Leader line from the box to the point.
    let dim = mix(col, BG, 0.35);
    let buf = f.buffer_mut();
    let (by, py, px) = (by as i32, py as i32, px as i32);
    // Stop beside the glyph; the selected Task keeps its chevrons.
    let gap = if selected { 2 } else { 1 };
    if side == 0 {
        let x_end = px - gap;
        for x in g.right() as i32..x_end {
            put(buf, x, by, "\u{2500}", dim, false, 0.0);
        }
        if by == py {
            put(buf, x_end, by, "\u{2574}", dim, false, 0.0);
        } else {
            put(buf, x_end, by, if py > by { "\u{256e}" } else { "\u{256f}" }, dim, false, 0.0);
            for y in by.min(py) + 1..by.max(py) {
                put(buf, x_end, y, "\u{2502}", dim, false, 0.0);
            }
            put(buf, x_end, py, if py > by { "\u{2570}" } else { "\u{256d}" }, dim, false, 0.0);
        }
    } else {
        let x0 = px + gap;
        for x in x0 + 1..g.x as i32 {
            put(buf, x, by, "\u{2500}", dim, false, 0.0);
        }
        if by == py {
            put(buf, x0, by, "\u{2576}", dim, false, 0.0);
        } else {
            put(buf, x0, by, if py > by { "\u{256d}" } else { "\u{2570}" }, dim, false, 0.0);
            for y in by.min(py) + 1..by.max(py) {
                put(buf, x0, y, "\u{2502}", dim, false, 0.0);
            }
            put(buf, x0, py, if py > by { "\u{256f}" } else { "\u{256e}" }, dim, false, 0.0);
        }
    }
}
