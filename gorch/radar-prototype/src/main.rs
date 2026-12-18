// PROTOTYPE, throwaway: four Ratatui radar variants, switch with [ ] or Tab, --variant AA|OCT|S1|K
use std::{
    f64::consts::TAU,
    io::{self, stdout, Write},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{Duration, Instant},
};

use ratatui::{
    crossterm::{
        event::{
            self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEventKind,
            KeyModifiers, MouseButton, MouseEventKind,
        },
        execute,
    },
    layout::{Alignment, Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    symbols::Marker,
    text::{Line, Span},
    widgets::{
        canvas::{Canvas, Circle, Line as CLine, Points},
        Block, BorderType, Clear, LineGauge, Paragraph, Wrap,
    },
    Frame,
};

// ---------------------------------------------------------------- data

const RED: u8 = 203;
const DARK_RED: u8 = 124;
const DIM: u8 = 66;
// per ring: idle, fading, just swept
const GLOW: [[u8; 3]; 5] = [[84, 120, 157], [177, 183, 225], [221, 228, 230], [81, 117, 159], [250, 253, 255]];
const LOOP_LIMIT: u32 = 3;
const SWEEP_SECS: f64 = 8.0;
const NOTICE: &str = "Sample Task, no live workspace";

const I_RADAR: &str = "\u{f05b}";
const I_LEFT: &str = "\u{f053}";
const I_RIGHT: &str = "\u{f054}";
const I_INFO: &str = "\u{f05a}";
const I_BLOCKED: &str = "\u{f071}";
const I_ABANDONED: &str = "\u{f00d}";
const I_EXPAND: &str = "\u{f065}";

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Waiting,
    Implement,
    Review,
    Published,
    Merged,
    Blocked,
    Abandoned,
}

impl Phase {
    fn name(self) -> &'static str {
        match self {
            Phase::Waiting => "waiting",
            Phase::Implement => "implement",
            Phase::Review => "review",
            Phase::Published => "published",
            Phase::Merged => "merged",
            Phase::Blocked => "blocked",
            Phase::Abandoned => "abandoned",
        }
    }
}

struct Task {
    key: &'static str,
    spec: &'static str,
    phase: Phase,
    title: &'static str,
    dep: Option<&'static str>,
    secs: u64,
    pr: Option<u32>,
    blocked: Option<&'static str>,
    held: bool,
    ring: u8,
    angle: f64,
}

impl Task {
    fn has_agent(&self) -> bool {
        matches!(self.phase, Phase::Implement | Phase::Review)
    }
    // glow 2 = just swept (bright), 1 = fading, 0 = idle
    fn tone(&self, ms: u128, glow: u8) -> Color {
        Color::Indexed(match self.phase {
            Phase::Blocked => {
                if ms % 1200 < 600 {
                    RED
                } else {
                    DARK_RED
                }
            }
            Phase::Abandoned => DIM,
            _ => GLOW[self.ring as usize - 1][glow as usize],
        })
    }
    fn icon(&self) -> &'static str {
        match self.phase {
            Phase::Blocked => I_BLOCKED,
            Phase::Abandoned => I_ABANDONED,
            _ => STAGES[5 - self.ring as usize].1,
        }
    }
}

// (name, icon, colour)
const STAGES: [(&str, &str, u8); 6] = [
    ("Wait", "\u{f017}", 250),
    ("Build", "\u{f0ad}", 81),
    ("Review", "\u{f002}", 221),
    ("PR", "\u{f126}", 177),
    ("Done", "\u{f00c}", 84),
    ("Blocked", I_BLOCKED, RED),
];

fn build_tasks() -> Vec<Task> {
    use Phase::*;
    let samples: [(&str, Phase, &str, Option<&str>); 13] = [
        ("auth/login-api", Implement, "Validate login requests", Some("schema")),
        ("auth/schema", Merged, "Create the account schema", None),
        ("auth/session", Review, "Rotate session tokens", Some("schema")),
        ("auth/logout", Waiting, "Invalidate active sessions", Some("session")),
        ("billing/invoice", Published, "Generate invoice PDFs", None),
        ("billing/webhook", Blocked, "Handle duplicate payments", None),
        ("billing/refund", Waiting, "Record partial refunds", Some("webhook")),
        ("billing/ledger", Implement, "Export ledger entries", Some("invoice")),
        ("search/index", Merged, "Index product titles", None),
        ("search/query", Published, "Parse search filters", Some("index")),
        ("search/filters", Review, "Filter by category", Some("query")),
        ("search/ranking", Implement, "Rank exact matches first", Some("query")),
        ("search/legacy", Abandoned, "Drop the old suggester", None),
    ];
    let mut tasks: Vec<Task> = samples
        .iter()
        .enumerate()
        .map(|(i, &(key, phase, title, dep))| {
            let pr = matches!(phase, Merged | Published).then_some(40 + i as u32);
            let ring = match phase {
                Waiting | Abandoned => 5,
                Implement => 4,
                Review => 3,
                Published => 2,
                Merged => 1,
                Blocked => 3,
            };
            Task {
                key,
                spec: key.split('/').next().unwrap(),
                phase,
                title,
                dep,
                secs: (i as u64 + 1) * 73,
                pr,
                blocked: (phase == Blocked).then_some("Retry the failed webhook?"),
                held: key == "billing/refund",
                ring,
                angle: 0.0,
            }
        })
        .collect();
    tasks.sort_by_key(|t| t.key);
    let mut specs: Vec<&str> = tasks.iter().map(|t| t.spec).collect();
    specs.dedup();
    for (s, spec) in specs.iter().enumerate() {
        let n = tasks.iter().filter(|t| t.spec == *spec).count();
        for (i, t) in tasks.iter_mut().filter(|t| t.spec == *spec).enumerate() {
            t.angle = TAU * (s as f64 + (i as f64 + 0.5) / n as f64) / specs.len() as f64;
        }
    }
    tasks
}

fn fmt_elapsed(s: u64) -> String {
    if s >= 3600 {
        format!("{}h{:02}m", s / 3600, s % 3600 / 60)
    } else {
        format!("{}m{:02}s", s / 60, s % 60)
    }
}

// ---------------------------------------------------------------- app state

const VARIANTS: [(&str, &str); 4] = [("AA", "Anti-aliased braille"), ("OCT", "Octant blocks"), ("S1", "Smooth sweep"), ("K", "Kitty graphics")];

struct App {
    tasks: Vec<Task>,
    variant: usize,
    sel: usize,
    help: bool,
    quit: bool,
    notice: Option<(String, Instant)>,
    start: Instant,
    // hit regions of the frame on screen: (cell col, cell row, task)
    points: Vec<(u16, u16, usize)>,
    pill: Option<(Rect, Rect, Rect)>,
    kitty: bool,
    cell: (u16, u16),
    image: Option<Rect>,
    gfx: Option<Gfx>,
    reset_gfx: bool,
    buf: Vec<u8>,
    frames: u32,
    cpu_prev: f64,
    scope: Scope,
    metric_t: Instant,
    stat: String,
    stat_gen: u32,
}

impl App {
    fn new(variant: usize, kitty: bool, cell: (u16, u16)) -> Self {
        App {
            tasks: build_tasks(),
            variant,
            sel: 0,
            help: false,
            quit: false,
            notice: None,
            start: Instant::now(),
            points: vec![],
            pill: None,
            kitty,
            cell,
            image: None,
            gfx: None,
            reset_gfx: false,
            buf: Vec::with_capacity(1 << 16),
            frames: 0,
            cpu_prev: 0.0,
            scope: Scope::default(),
            metric_t: Instant::now(),
            stat: String::new(),
            stat_gen: 0,
        }
    }

    fn ms(&self) -> u128 {
        self.start.elapsed().as_millis()
    }

    fn cycle_task(&mut self, dir: isize) {
        self.sel = (self.sel as isize + dir).rem_euclid(self.tasks.len() as isize) as usize;
    }

    fn cycle_variant(&mut self, dir: isize) {
        self.variant = (self.variant as isize + dir).rem_euclid(4) as usize;
    }

    fn enter(&mut self) {
        self.notice = Some((NOTICE.into(), Instant::now()));
    }

    fn key(&mut self, code: KeyCode, mods: KeyModifiers) {
        match code {
            KeyCode::Char('c') if mods.contains(KeyModifiers::CONTROL) => self.quit = true,
            KeyCode::Char('q') => self.quit = true,
            KeyCode::Char('[') | KeyCode::BackTab => self.cycle_variant(-1),
            KeyCode::Char(']') | KeyCode::Tab => self.cycle_variant(1),
            KeyCode::Right | KeyCode::Down | KeyCode::Char('l' | 'j') => self.cycle_task(1),
            KeyCode::Left | KeyCode::Up | KeyCode::Char('h' | 'k') => self.cycle_task(-1),
            KeyCode::Enter => self.enter(),
            KeyCode::Esc => self.notice = None,
            KeyCode::Char('?') => self.help = !self.help,
            _ => {}
        }
    }

    fn click(&mut self, col: u16, row: u16) {
        let at = |r: Rect| col >= r.x && col < r.x + r.width && row >= r.y && row < r.y + r.height;
        if let Some((all, left, right)) = self.pill {
            if at(left) {
                return self.cycle_variant(-1);
            }
            if at(right) {
                return self.cycle_variant(1);
            }
            if at(all) {
                return;
            }
        }
        // nearest radar point on the clicked row, within its chevron cells
        let hit = self
            .points
            .iter()
            .filter(|&&(c, r, _)| r == row && c.abs_diff(col) <= 1)
            .min_by_key(|&&(c, _, _)| c.abs_diff(col))
            .map(|&(_, _, i)| i);
        if let Some(i) = hit {
            self.sel = i;
        }
    }

    fn mouse(&mut self, kind: MouseEventKind, col: u16, row: u16) {
        match kind {
            MouseEventKind::Down(MouseButton::Left) => self.click(col, row),
            MouseEventKind::ScrollDown => self.cycle_task(1),
            MouseEventKind::ScrollUp => self.cycle_task(-1),
            _ => {}
        }
    }
}

// ---------------------------------------------------------------- shared helpers

fn c(n: u8) -> Color {
    Color::Indexed(n)
}

fn fg(n: u8) -> Style {
    Style::new().fg(c(n))
}

fn badge(text: String, color: Color) -> Span<'static> {
    Span::styled(format!(" {text} "), Style::new().fg(c(16)).bg(color).add_modifier(Modifier::BOLD))
}

fn panel(title: Line<'static>) -> Block<'static> {
    Block::bordered().border_type(BorderType::Rounded).border_style(fg(240)).title(title)
}

fn title(text: String) -> Line<'static> {
    Line::from(Span::styled(text, fg(255).add_modifier(Modifier::BOLD)))
}

fn legend() -> Line<'static> {
    let mut spans = vec![Span::raw(" ")];
    for (name, icon, color) in STAGES {
        spans.push(Span::styled(format!("{icon} "), fg(color)));
        spans.push(Span::styled(format!("{name}  "), fg(245)));
    }
    Line::from(spans)
}

fn header(f: &mut Frame, app: &App, area: Rect) {
    let mut line = Line::from(vec![
        Span::styled(format!(" {I_RADAR} gorch radar "), Style::new().fg(c(16)).bg(c(84)).add_modifier(Modifier::BOLD)),
        badge("PROTOTYPE".into(), c(221)),
        Span::styled(
            format!("  {}  \u{b7}  {}", VARIANTS[app.variant].0, app.tasks[app.sel].key),
            fg(252),
        ),
    ]);
    line.spans.push(Span::styled(format!("  {}", app.stat), fg(245)));
    if app.variant == 3 && !app.kitty {
        line.spans.push(Span::raw("  "));
        line.spans.push(badge("Kitty graphics unavailable".into(), c(RED)));
    }
    f.render_widget(Paragraph::new(line).style(Style::new().bg(c(236))), area);
}

fn footer(f: &mut Frame, app: &App, area: Rect) {
    let line = if let Some((msg, _)) = &app.notice {
        Line::from(vec![Span::styled(format!(" {I_INFO} "), fg(81)), Span::styled(msg.clone(), fg(255))])
    } else if app.help {
        Line::from(Span::styled(
            " arrows/wheel select  click a point selects  Enter open  [ ] Tab variant  q quit",
            fg(245),
        ))
    } else {
        let hints = [("\u{2190}\u{2192}", "select"), ("Enter", "open"), ("?", "help"), ("[ ]", "variant"), ("q", "quit")];
        let short = area.width < 72;
        let mut spans = vec![Span::raw(" ")];
        for (k, l) in hints {
            spans.push(Span::styled(format!(" {k} "), fg(255).bg(c(238))));
            if !short {
                spans.push(Span::styled(format!(" {l}  "), fg(245)));
            } else {
                spans.push(Span::raw(" "));
            }
        }
        Line::from(spans)
    };
    f.render_widget(Paragraph::new(line), area);
}

struct Pt {
    idx: usize,
    col: i32,
    row: i32,
    px: f64,
    py: f64,
    glow: u8,
}

// ring greys: S1 graded 242 (inner) to 238 (outer), others flat
fn ring_grey(mode: usize, k: usize) -> Color {
    c(match mode {
        0 => [29, 96, 101, 31, 240][k - 1],
        1 => [242, 241, 240, 239, 238][k - 1],
        _ => 238,
    })
}

fn halo_dim(t: &Task) -> Color {
    c(match t.phase {
        Phase::Blocked => 52,
        Phase::Abandoned => 238,
        _ => [29, 96, 101, 31, 240][t.ring as usize - 1],
    })
}

/// Braille radar scope into `area`; mode 0 original, 1 smooth sweep, 2 quiet glow.
/// Dot space is square: the canvas is 2w x 4h dots. Points are labels, drawn after every
/// braille layer, so nothing from the sweep hides them.
fn draw_radar(f: &mut Frame, app: &mut App, area: Rect, mode: usize) {
    let (w, h) = (area.width as i32, area.height as i32);
    if w < 6 || h < 3 {
        return;
    }
    let (wd, hd) = (2.0 * w as f64, 4.0 * h as f64);
    let (cx, cy) = (wd / 2.0, hd / 2.0);
    let rmax = ((w - 4) as f64).min(2.0 * h as f64 - 3.0).max(1.0);
    let ms = app.ms();
    let secs = ms as f64 / 1000.0;
    let sweep = -(secs % SWEEP_SECS) / SWEEP_SECS * TAU;

    let mut pts: Vec<Pt> = app
        .tasks
        .iter()
        .enumerate()
        .map(|(idx, t)| {
            let r = rmax * t.ring as f64 / 5.0;
            let (px, py) = (cx + r * t.angle.cos(), cy + r * t.angle.sin());
            let col = ((px / 2.0).floor() as i32).clamp(1, w - 2);
            let row = (((hd - py) / 4.0).floor() as i32).clamp(0, h - 1);
            // seconds since the sweep passed this point: it moves clockwise
            let since = (t.angle - sweep).rem_euclid(TAU) / TAU * SWEEP_SECS;
            let glow = if mode != 1 { 0 } else if since < 0.3 { 2 } else if since < 1.0 { 1 } else { 0 };
            Pt { idx, col, row, px, py, glow }
        })
        .collect();
    // the selected point is drawn last so its marker stays on top
    pts.sort_by_key(|p| p.idx == app.sel);

    let tasks = &app.tasks;
    let sel = app.sel;
    // label anchors: invert ratatui's label cell formula so print() lands in the chosen cell
    let lab = |col: i32, row: i32| {
        let x = (col.clamp(0, w - 2) as f64 + 0.3) * wd / (w - 1) as f64;
        let y = hd - (row as f64 + 0.3) * hd / (h - 1) as f64;
        (x, y)
    };
    let canvas = Canvas::default()
        .marker(Marker::Braille)
        .x_bounds([0.0, wd])
        .y_bounds([0.0, hd])
        .paint(|ctx| {
            // crosshair: dotted in the original, one barely visible solid line in S1, none in S2
            match mode {
                0 => {
                    let mut dots = vec![];
                    let mut d = -rmax;
                    while d <= rmax {
                        dots.push((cx + d, cy));
                        dots.push((cx, cy + d));
                        d += 4.0;
                    }
                    ctx.draw(&Points { coords: &dots, color: c(238) });
                }
                1 => {
                    ctx.draw(&CLine { x1: cx - rmax, y1: cy, x2: cx + rmax, y2: cy, color: c(236) });
                    ctx.draw(&CLine { x1: cx, y1: cy - rmax, x2: cx, y2: cy + rmax, color: c(236) });
                }
                _ => {}
            }
            for k in 1..=5 {
                ctx.draw(&Circle { x: cx, y: cy, radius: rmax * k as f64 / 5.0, color: ring_grey(mode, k) });
            }
            ctx.layer();
            let ray = |ctx: &mut ratatui::widgets::canvas::Context, a: f64, color: u8| {
                ctx.draw(&CLine { x1: cx, y1: cy, x2: cx + rmax * a.cos(), y2: cy + rmax * a.sin(), color: c(color) });
            };
            match mode {
                0 => {
                    for (j, tone) in [84, 48, 41, 34, 28, 22, 29, 23].iter().enumerate().rev() {
                        ray(ctx, sweep + j as f64 * 0.09, *tone);
                    }
                }
                1 => {
                    // filled wedge: closely spaced rays, tail first so the leading edge wins
                    let ramp = [22, 28, 29, 35, 41, 47, 84];
                    let (width, step) = (0.5_f64, 0.008_f64);
                    let mut off = width;
                    while off >= 0.0 {
                        let level = (((1.0 - off / width) * ramp.len() as f64) as usize).min(ramp.len() - 1);
                        ray(ctx, sweep + off, ramp[level]);
                        off -= step;
                    }
                }
                _ => {
                    for (j, tone) in [23, 35, 84].iter().enumerate() {
                        ray(ctx, sweep + (2 - j) as f64 * 0.05, *tone);
                    }
                }
            }
            ctx.layer();
            if mode == 2 {
                let pulse = (secs * TAU / 2.4).sin() * 0.5 + 0.5;
                for p in &pts {
                    let t = &tasks[p.idx];
                    if p.idx == sel {
                        let radius = 3.0 + 4.0 * pulse;
                        let color = if pulse > 0.5 { t.tone(ms, 0) } else { halo_dim(t) };
                        ctx.draw(&Circle { x: p.px, y: p.py, radius, color });
                    } else {
                        let coords: Vec<(f64, f64)> =
                            (0..8).map(|i| (p.px + 3.5 * (i as f64 * TAU / 8.0).cos(), p.py + 3.5 * (i as f64 * TAU / 8.0).sin())).collect();
                        ctx.draw(&Points { coords: &coords, color: halo_dim(t) });
                    }
                }
                ctx.layer();
            }
            for p in &pts {
                let t = &tasks[p.idx];
                let mark = Style::new().fg(t.tone(ms, p.glow)).add_modifier(Modifier::BOLD);
                let chev = fg(255).add_modifier(Modifier::BOLD);
                let marked = p.idx == sel && mode != 2;
                let (spans, start) = if mode == 0 {
                    if marked {
                        (vec![Span::styled(I_RIGHT, chev), Span::styled(t.icon(), mark), Span::styled(I_LEFT, chev)], p.col - 1)
                    } else {
                        (vec![Span::raw(" "), Span::styled(t.icon(), mark), Span::raw(" ")], p.col - 1)
                    }
                } else if marked {
                    (vec![Span::styled(I_RIGHT, chev), Span::styled(t.icon(), mark), Span::styled(I_LEFT, chev)], p.col - 1)
                } else {
                    (vec![Span::styled(t.icon(), mark)], p.col)
                };
                let (x, y) = lab(start.max(0), p.row);
                ctx.print(x, y, Line::from(spans));
            }
        });
    f.render_widget(canvas, area);
    for p in &pts {
        app.points.push((area.x + p.col as u16, area.y + p.row as u16, p.idx));
    }
}

fn detail(f: &mut Frame, app: &App, area: Rect) {
    let t = &app.tasks[app.sel];
    let tone = t.tone(app.ms(), 0);
    let mut head = vec![
        Line::from(vec![
            Span::styled(format!("{} ", t.icon()), Style::new().fg(tone)),
            Span::styled(t.key, fg(255).add_modifier(Modifier::BOLD)),
            Span::raw(" "),
            badge(t.phase.name().to_uppercase(), tone),
        ]),
        Line::from(Span::styled(t.title, fg(252))),
    ];
    if t.held {
        head[0].spans.push(Span::raw(" "));
        head[0].spans.push(badge("HELD".into(), c(214)));
    }
    if let Some(b) = t.blocked {
        head.push(Line::from(Span::styled(format!("{I_BLOCKED} {b}"), fg(RED).add_modifier(Modifier::BOLD))));
    }
    if t.has_agent() {
        head.push(Line::from(vec![
            Span::styled("agent ", fg(245)),
            Span::styled(format!("Codex \u{b7} {} \u{b7} {}", t.phase.name(), fmt_elapsed(t.secs + app.start.elapsed().as_secs())), fg(252)),
        ]));
    }
    let mut tail = vec![];
    if let Some(pr) = t.pr {
        tail.push(Line::from(vec![Span::styled("PR     ", fg(245)), Span::styled(format!("#{pr}  https://example.org/pull/{pr}"), fg(177))]));
    }
    tail.push(Line::from(vec![Span::styled("deps   ", fg(245)), Span::styled(t.dep.unwrap_or("none"), fg(252))]));
    tail.push(Line::from(vec![Span::styled("branch ", fg(245)), Span::styled(format!("feat/{}", t.key), fg(252))]));
    let gauge_h = u16::from(t.has_agent());
    let parts = Layout::vertical([Constraint::Length(head.len() as u16), Constraint::Length(gauge_h), Constraint::Min(0)]).split(area);
    f.render_widget(Paragraph::new(head).wrap(Wrap { trim: true }), parts[0]);
    if t.has_agent() {
        f.render_widget(
            LineGauge::default()
                .label(format!("loop 1/{LOOP_LIMIT} "))
                .ratio(1.0 / LOOP_LIMIT as f64)
                .filled_style(fg(221))
                .unfilled_style(fg(238)),
            parts[1],
        );
    }
    f.render_widget(Paragraph::new(tail).wrap(Wrap { trim: true }), parts[2]);
}

// ---------------------------------------------------------------- layout shared by every variant

fn render_scope(f: &mut Frame, app: &mut App, body: Rect) {
    let parts = if body.width >= 76 {
        Layout::horizontal([Constraint::Min(10), Constraint::Length((body.width * 40 / 100).min(46))]).split(body)
    } else {
        Layout::vertical([Constraint::Min(4), Constraint::Length((body.height * 2 / 5).min(9))]).split(body)
    };
    let blk = panel(title(format!(" {I_RADAR} Radar "))).title_bottom(legend());
    let inner = blk.inner(parts[0]);
    f.render_widget(blk, parts[0]);
    match app.variant {
        0 | 1 => draw_scope(f, app, inner, app.variant == 1),
        3 if app.kitty => place_image(app, inner),
        // K without graphics falls back to the S1 look
        _ => draw_radar(f, app, inner, 1),
    }

    let blk = panel(title(format!(" Task {}/{} ", app.sel + 1, app.tasks.len())));
    let inner = blk.inner(parts[1]);
    f.render_widget(blk, parts[1]);
    detail(f, app, Rect { x: inner.x + 1, width: inner.width.saturating_sub(2), ..inner });
}

// ---------------------------------------------------------------- frame

fn render(f: &mut Frame, app: &mut App) {
    app.points.clear();
    app.image = None;
    app.pill = None;
    if let Some((_, at)) = &app.notice {
        if at.elapsed() > Duration::from_secs(4) {
            app.notice = None;
        }
    }
    let area = f.area();
    if area.width < 20 || area.height < 6 {
        f.render_widget(Paragraph::new(format!("{I_EXPAND} Expand pane")).alignment(Alignment::Center), area);
        return;
    }
    let [head, body, foot] = Layout::vertical([Constraint::Length(1), Constraint::Min(1), Constraint::Length(1)]).areas(area);
    header(f, app, head);
    render_scope(f, app, body);
    // floating variant switcher text, drawn last
    let (letter, name) = VARIANTS[app.variant];
    let mut text = format!(" {I_LEFT}  {letter}  {name}  {I_RIGHT} ");
    if text.chars().count() as u16 > area.width {
        text = format!(" {I_LEFT} {letter} {I_RIGHT} ");
    }
    let w = text.chars().count() as u16;
    let x = area.x + (area.width - w) / 2;
    footer(f, app, Rect::new(foot.x, foot.y, x.saturating_sub(foot.x), 1));
    let r = Rect::new(x, area.bottom() - 1, w, 1);
    f.render_widget(Clear, r);
    let arrow = Style::new().fg(c(16)).bg(c(214)).add_modifier(Modifier::BOLD);
    let mid = Style::new().fg(c(16)).bg(c(255)).add_modifier(Modifier::BOLD);
    let chars: Vec<char> = text.chars().collect();
    let spans = vec![
        Span::styled(chars[..4.min(chars.len())].iter().collect::<String>(), arrow),
        Span::styled(chars[4.min(chars.len())..chars.len() - 3.min(chars.len())].iter().collect::<String>(), mid),
        Span::styled(chars[chars.len() - 3.min(chars.len())..].iter().collect::<String>(), arrow),
    ];
    f.render_widget(Paragraph::new(Line::from(spans)), r);
    app.pill = Some((r, Rect::new(x, r.y, 4.min(w), 1), Rect::new(x + w - 3.min(w), r.y, 3.min(w), 1)));
}

// ---------------------------------------------------------------- terminal

fn restore() {
    if KITTY_USED.load(Ordering::Relaxed) {
        let mut buf = Vec::new();
        delete_all(&mut buf);
        let _ = stdout().write_all(&buf);
        let _ = stdout().flush();
    }
    let _ = execute!(stdout(), DisableMouseCapture);
    ratatui::restore();
    let _ = execute!(stdout(), ratatui::crossterm::cursor::Show);
}

fn run() -> io::Result<()> {
    let mut variant = 0;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let v = if a == "--variant" { args.next() } else { a.strip_prefix("--variant=").map(String::from) };
        if let Some(v) = v {
            variant = match v.to_uppercase().as_str() {
                "OCT" => 1,
                "S1" => 2,
                "K" => 3,
                _ => 0,
            };
        }
    }
    let mut terminal = ratatui::init();
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore();
        hook(info);
    }));
    let (kitty, probed) = probe_terminal();
    let mut cell = (9, 18);
    if let Some(px) = window_cell().or(probed) {
        cell = px;
    }
    execute!(stdout(), EnableMouseCapture)?;
    let mut app = App::new(variant, kitty, cell);
    if let Some(n) = std::env::var("SWEEP_N").ok().and_then(|v| v.parse::<usize>().ok()) {
        SWEEP_N.store(n.clamp(8, MAX_SWEEP), Ordering::Relaxed);
    }
    let result = (|| -> io::Result<()> {
        let mut next = Instant::now();
        let mut dirty = true;
        let mut last_key = None;
        let mut last_draw = Instant::now();
        while !app.quit {
            // fixed timestep: serve input until the next deadline
            loop {
                let now = Instant::now();
                if now >= next || app.quit {
                    break;
                }
                if event::poll(next - now)? {
                    loop {
                        match event::read()? {
                            Event::Key(k) if k.kind == KeyEventKind::Press => {
                                app.key(k.code, k.modifiers);
                                dirty = true;
                            }
                            Event::Mouse(m) => {
                                app.mouse(m.kind, m.column, m.row);
                                dirty |= !matches!(m.kind, MouseEventKind::Moved | MouseEventKind::Drag(_) | MouseEventKind::Up(_));
                            }
                            Event::Resize(..) => {
                                if let Some(px) = window_cell() {
                                    app.cell = px;
                                }
                                app.reset_gfx = true;
                                dirty = true;
                            }
                            _ => {}
                        }
                        if !event::poll(Duration::ZERO)? {
                            break;
                        }
                    }
                }
            }
            let now = Instant::now();
            let frame = if app.variant == 3 && app.kitty { Duration::from_micros(16_667) } else { Duration::from_micros(33_333) };
            next += frame;
            if next + frame < now {
                next = now + frame;
            }
            // Ratatui text only redraws when its content changes; braille variants animate at ~30 fps
            let animated = !(app.variant == 3 && app.kitty);
            let key = text_key(&app);
            if dirty || Some(key) != last_key || (animated && last_draw.elapsed() >= Duration::from_millis(25)) {
                terminal.draw(|f| render(f, &mut app))?;
                dirty = false;
                last_key = Some(key);
                last_draw = now;
            }
            sync_images(&mut app)?;
            animate(&mut app)?;
            app.frames += 1;
            if app.metric_t.elapsed() >= Duration::from_secs(1) {
                let wall = app.metric_t.elapsed().as_secs_f64();
                let cpu = cpu_secs();
                app.stat = format!("{} fps  {:.1}% CPU  {:.1} MB", app.frames, (cpu - app.cpu_prev) / wall * 100.0, rss_mb());
                app.cpu_prev = cpu;
                app.stat_gen += 1;
                app.frames = 0;
                app.metric_t = Instant::now();
            }
        }
        Ok(())
    })();
    restore();
    result
}

fn main() -> io::Result<()> {
    run()
}

// ---------------------------------------------------------------- kitty graphics

fn window_cell() -> Option<(u16, u16)> {
    let ws = ratatui::crossterm::terminal::window_size().ok()?;
    (ws.columns > 0 && ws.rows > 0 && ws.width > 0 && ws.height > 0).then(|| (ws.width / ws.columns, ws.height / ws.rows))
}

/// Ask the terminal for Kitty graphics support and the cell size in pixels, fenced by DA1.
/// Returns (supported, cell pixels from CSI 16 t). Runs after raw mode is on, before the event loop.
fn probe_terminal() -> (bool, Option<(u16, u16)>) {
    let mut out = stdout();
    let _ = out.write_all(b"\x1b[16t\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c");
    let _ = out.flush();
    let mut buf: Vec<u8> = vec![];
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let mut pfd = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
        // SAFETY: plain poll/read on stdin with valid buffers
        let ready = unsafe { libc::poll(&mut pfd, 1, left.as_millis() as i32) };
        if ready <= 0 {
            break;
        }
        let mut chunk = [0u8; 256];
        let n = unsafe { libc::read(0, chunk.as_mut_ptr().cast(), chunk.len()) };
        if n <= 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n as usize]);
        let text = String::from_utf8_lossy(&buf);
        if text.find("\x1b[?").is_some_and(|i| text[i..].contains('c')) {
            break; // the DA1 fence arrived after every other reply
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let ok = text.contains("_Gi=31;OK");
    let px = text.find("\x1b[6;").and_then(|i| {
        let rest = &text[i + 4..];
        let end = rest.find('t')?;
        let mut it = rest[..end].split(';');
        let (h, w): (u16, u16) = (it.next()?.parse().ok()?, it.next()?.parse().ok()?);
        (w > 0 && h > 0).then_some((w, h))
    });
    (ok, px)
}

const BG_ID: u32 = 4700;
const SPRITE_BASE: u32 = 5000;
const SPRITE_COUNT: u32 = 60;
const SWEEP_BASE: u32 = 10000;
const MAX_SWEEP: usize = 480;
const PID_SWEEP: u32 = 1;
const PID_BG: u32 = 2;
const PID_TASK: u32 = 100;
const PID_OVERLAY: u32 = 900;
const LEVELS: u32 = 8;
static KITTY_USED: AtomicBool = AtomicBool::new(false);
static SWEEP_N: AtomicUsize = AtomicUsize::new(240);

struct Place {
    col: u16,
    row: u16,
    xo: u32,
    yo: u32,
    sx: u32,
    sy: u32,
    w: u32,
    h: u32,
}

struct Gfx {
    rect: Rect,
    cell: (u16, u16),
    n: usize,
    sweep: Option<usize>,
    tasks: Vec<Option<u32>>,
    overlay: Option<(usize, u32)>,
    places: Vec<Place>,
}

fn text_key(app: &App) -> (usize, bool, usize, bool, u64, bool, u32) {
    let blocked = app.tasks[app.sel].phase == Phase::Blocked;
    let notice = app.notice.as_ref().is_some_and(|(_, t)| t.elapsed() < Duration::from_secs(4));
    (app.sel, app.help, app.variant, notice, app.start.elapsed().as_secs(), blocked && (app.ms() / 600) % 2 == 1, app.stat_gen)
}

fn delete_all(buf: &mut Vec<u8>) {
    let ids = std::iter::once(BG_ID)
        .chain((0..SPRITE_COUNT).map(|i| SPRITE_BASE + i))
        .chain((0..MAX_SWEEP as u32).map(|i| SWEEP_BASE + i));
    for id in ids {
        let _ = write!(buf, "\x1b_Ga=d,d=I,i={id},q=2\x1b\\");
    }
}

fn geo(w: u32, h: u32) -> Geo {
    let (w, h) = (w as f32, h as f32);
    let u = (w.min(h) / 480.0).max(0.6);
    Geo { cx: w / 2.0, cy: h / 2.0, rmax: (w.min(h) / 2.0 - 6.0 * u).max(8.0), u }
}

struct Geo {
    cx: f32,
    cy: f32,
    rmax: f32,
    u: f32,
}

fn point_px(g: &Geo, t: &Task) -> (f32, f32) {
    let r = g.rmax * t.ring as f32 / 5.0;
    (g.cx + r * t.angle.cos() as f32, g.cy - r * t.angle.sin() as f32)
}

fn rect_px(app: &App, r: Rect) -> (u32, u32) {
    (r.width as u32 * app.cell.0 as u32, r.height as u32 * app.cell.1 as u32)
}

/// Register the image rectangle and the hit cells of every point.
fn place_image(app: &mut App, inner: Rect) {
    if inner.width < 6 || inner.height < 3 {
        return;
    }
    app.image = Some(inner);
    let (w, h) = rect_px(app, inner);
    let g = geo(w, h);
    for (idx, t) in app.tasks.iter().enumerate() {
        let (x, y) = point_px(&g, t);
        let col = ((x / app.cell.0 as f32) as u16).min(inner.width - 1);
        let row = ((y / app.cell.1 as f32) as u16).min(inner.height - 1);
        app.points.push((inner.x + col, inner.y + row, idx));
    }
}

fn xterm(n: u8) -> (u8, u8, u8) {
    match n {
        16..=231 => {
            let l = [0, 95, 135, 175, 215, 255];
            let n = n - 16;
            (l[(n / 36) as usize], l[(n / 6 % 6) as usize], l[(n % 6) as usize])
        }
        232..=255 => {
            let v = 8 + 10 * (n - 232);
            (v, v, v)
        }
        _ => (128, 128, 128),
    }
}

fn mix(a: (u8, u8, u8), b: (u8, u8, u8), t: f32) -> (u8, u8, u8) {
    let f = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t.clamp(0.0, 1.0)).round() as u8;
    (f(a.0, b.0), f(a.1, b.1), f(a.2, b.2))
}

fn paint_of((r, g, b): (u8, u8, u8), a: f32) -> tiny_skia::Paint<'static> {
    let mut p = tiny_skia::Paint::default();
    p.set_color_rgba8(r, g, b, (a.clamp(0.0, 1.0) * 255.0) as u8);
    p.anti_alias = true;
    p
}

fn straight(pm: &tiny_skia::Pixmap) -> Vec<u8> {
    pm.pixels()
        .iter()
        .flat_map(|p| {
            let c = p.demultiply();
            [c.red(), c.green(), c.blue(), c.alpha()]
        })
        .collect()
}

/// Static background: rings, crosshair and centre mark, drawn in screen pixels scaled by `sb`.
fn background(w: u32, h: u32, sb: f32) -> (u32, u32, Vec<u8>) {
    use tiny_skia::{Color, FillRule, LineCap, PathBuilder, Pixmap, Stroke, Transform};
    let (iw, ih) = (((w as f32 * sb).round() as u32).max(8), ((h as f32 * sb).round() as u32).max(8));
    let mut pm = Pixmap::new(iw, ih).expect("pixmap");
    pm.fill(Color::from_rgba8(10, 12, 14, 255));
    let g = geo(w, h);
    let (cx, cy, rmax, u) = (g.cx, g.cy, g.rmax, g.u);
    let tf = Transform::from_scale(iw as f32 / w as f32, ih as f32 / h as f32);
    let stroke = |w: f32| Stroke { width: w, line_cap: LineCap::Round, ..Stroke::default() };
    let mut pb = PathBuilder::new();
    pb.move_to(cx - rmax, cy);
    pb.line_to(cx + rmax, cy);
    pb.move_to(cx, cy - rmax);
    pb.line_to(cx, cy + rmax);
    if let Some(path) = pb.finish() {
        pm.stroke_path(&path, &paint_of(xterm(236), 0.8), &stroke(u), tf, None);
    }
    for k in 1..=5 {
        if let Some(path) = PathBuilder::from_circle(cx, cy, rmax * k as f32 / 5.0) {
            pm.stroke_path(&path, &paint_of(xterm([242, 241, 240, 239, 238][k - 1]), 0.9), &stroke(u), tf, None);
        }
    }
    let green = xterm(84);
    if let Some(path) = PathBuilder::from_circle(cx, cy, 5.0 * u) {
        pm.stroke_path(&path, &paint_of(green, 0.9), &stroke(1.2 * u), tf, None);
    }
    if let Some(path) = PathBuilder::from_circle(cx, cy, 1.8 * u) {
        pm.fill_path(&path, &paint_of(green, 1.0), FillRule::Winding, tf, None);
    }
    (iw, ih, pm.data().to_vec())
}

/// Per-pixel polar coordinates of the sweep image, shared by every wedge sprite.
struct Polar {
    w: u32,
    h: u32,
    r: Vec<f32>,
    ang: Vec<f32>,
}

fn polar(w: u32, h: u32, sw: u32, sh: u32) -> Polar {
    let g = geo(w, h);
    let mut r = Vec::with_capacity((sw * sh) as usize);
    let mut ang = Vec::with_capacity((sw * sh) as usize);
    for y in 0..sh {
        let dy = g.cy - (y as f32 + 0.5) * h as f32 / sh as f32;
        for x in 0..sw {
            let dx = (x as f32 + 0.5) * w as f32 / sw as f32 - g.cx;
            r.push((dx * dx + dy * dy).sqrt());
            ang.push(dy.atan2(dx));
        }
    }
    Polar { w: sw, h: sh, r, ang }
}

/// Conical-gradient wedge with leading edge at `lead` (radians, clockwise sweep), straight RGBA.
fn wedge(p: &Polar, rmax: f32, lead: f32, out: &mut Vec<u8>) {
    let green = xterm(84);
    let bright = xterm(120);
    let width = 0.61_f32;
    out.clear();
    out.resize((p.w * p.h * 4) as usize, 0);
    for (i, (&r, &ang)) in p.r.iter().zip(&p.ang).enumerate() {
        if r > rmax + 1.0 {
            continue;
        }
        let off = (ang - lead).rem_euclid(TAU as f32);
        if off >= width {
            continue;
        }
        let circ = (rmax + 0.5 - r).clamp(0.0, 1.0);
        let t = 1.0 - off / width;
        let mut a = t * t * 0.5 * (0.3 + 0.7 * r / rmax) * circ;
        let e = (1.0 - off / 0.025).max(0.0);
        a += (0.95 * circ - a).max(0.0) * e;
        if a < 0.004 {
            continue;
        }
        let col = mix(green, bright, e);
        out[i * 4..i * 4 + 4].copy_from_slice(&[col.0, col.1, col.2, (a.min(1.0) * 255.0) as u8]);
    }
}

fn sprite_size(u: f32) -> u32 {
    (2.0 * (5.2 * 4.5 * u).ceil()) as u32
}

fn sprite_ids() -> impl Iterator<Item = u32> {
    (0..=47).chain(std::iter::once(48)).chain(50..=57).map(|k| SPRITE_BASE + k)
}

/// Point sprites: ring colour x glow level, blocked pulse, abandoned cross, selection overlay.
fn sprite_rgba(id: u32, s: u32, u: f32) -> Vec<u8> {
    use tiny_skia::{Color, FillRule, GradientStop, LineCap, PathBuilder, Pixmap, Point, RadialGradient, SpreadMode, Stroke, Transform};
    let k = id - SPRITE_BASE;
    let mut pm = Pixmap::new(s, s).expect("pixmap");
    let c = s as f32 / 2.0;
    let pr = 4.5 * u;
    let none = Transform::identity();
    let stroke = |w: f32| Stroke { width: w, line_cap: LineCap::Round, ..Stroke::default() };
    let lvl = |n: u32| n as f32 / (LEVELS - 1) as f32;
    if k >= 50 {
        let pulse = lvl(k - 50);
        if let Some(path) = PathBuilder::from_circle(c, c, pr * 2.4) {
            pm.stroke_path(&path, &paint_of((255, 255, 255), 0.55 + 0.35 * pulse), &stroke(1.5 * u), none, None);
        }
        if let Some(path) = PathBuilder::from_circle(c, c, pr * (3.2 + pulse)) {
            pm.stroke_path(&path, &paint_of((255, 255, 255), 0.25 * (1.0 - pulse) + 0.08), &stroke(1.2 * u), none, None);
        }
        return straight(&pm);
    }
    if k == 48 {
        let base = xterm(DIM);
        let mut pb = PathBuilder::new();
        let d = pr * 0.8;
        pb.move_to(c - d, c - d);
        pb.line_to(c + d, c + d);
        pb.move_to(c - d, c + d);
        pb.line_to(c + d, c - d);
        if let Some(path) = pb.finish() {
            pm.stroke_path(&path, &paint_of(base, 0.9), &stroke(1.6 * u), none, None);
        }
        return straight(&pm);
    }
    let (base, glow, blink, blocked) = if k >= 40 {
        let b = lvl(k - 40);
        (mix(xterm(DARK_RED), xterm(RED), b), 0.0, b, true)
    } else {
        (xterm(GLOW[(k / LEVELS) as usize][0]), lvl(k % LEVELS), 0.0, false)
    };
    let radius = pr * (3.0 + 2.0 * glow + if blocked { 2.0 * blink } else { 0.0 });
    let alpha = 0.3 + 0.4 * glow + if blocked { 0.3 * blink } else { 0.0 };
    let stop = |pos: f32, a: f32| GradientStop::new(pos, Color::from_rgba8(base.0, base.1, base.2, (a.clamp(0.0, 1.0) * 255.0) as u8));
    let shader = RadialGradient::new(
        Point::from_xy(c, c),
        Point::from_xy(c, c),
        radius,
        vec![stop(0.0, alpha), stop(0.35, alpha * 0.35), stop(1.0, 0.0)],
        SpreadMode::Pad,
        none,
    );
    if let (Some(shader), Some(path)) = (shader, PathBuilder::from_circle(c, c, radius)) {
        let mut p = tiny_skia::Paint::default();
        p.shader = shader;
        p.anti_alias = true;
        pm.fill_path(&path, &p, FillRule::Winding, none, None);
    }
    if let Some(path) = PathBuilder::from_circle(c, c, pr) {
        pm.fill_path(&path, &paint_of(mix(base, (255, 255, 255), 0.5 * glow), 1.0), FillRule::Winding, none, None);
    }
    straight(&pm)
}

fn base64(data: &[u8], out: &mut Vec<u8>) {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for ch in data.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63]);
        out.push(T[(n >> 12) as usize & 63]);
        out.push(if ch.len() > 1 { T[(n >> 6) as usize & 63] } else { b'=' });
        out.push(if ch.len() > 2 { T[n as usize & 63] } else { b'=' });
    }
}

/// Upload one RGBA image (transmit only) as zlib-compressed 4096-byte chunks.
fn transmit(out: &mut Vec<u8>, id: u32, w: u32, h: u32, rgba: &[u8]) -> io::Result<()> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(rgba)?;
    let z = z.finish()?;
    let mut b64 = Vec::with_capacity(z.len() * 4 / 3 + 4);
    base64(&z, &mut b64);
    let n = b64.len().div_ceil(4096).max(1);
    for (i, chunk) in b64.chunks(4096).enumerate() {
        let more = u8::from(i + 1 < n);
        if i == 0 {
            write!(out, "\x1b_Ga=t,f=32,o=z,s={w},v={h},i={id},q=2,m={more};")?;
        } else {
            write!(out, "\x1b_Gq=2,m={more};")?;
        }
        out.extend_from_slice(chunk);
        out.extend_from_slice(b"\x1b\\");
    }
    Ok(())
}

fn place_full(out: &mut Vec<u8>, rect: Rect, id: u32, pid: u32, z: i32) {
    let _ = write!(
        out,
        "\x1b[{};{}H\x1b_Ga=p,i={id},p={pid},c={},r={},z={z},C=1,q=2\x1b\\",
        rect.y + 1,
        rect.x + 1,
        rect.width,
        rect.height
    );
}

fn place_sprite(out: &mut Vec<u8>, rect: Rect, id: u32, pid: u32, p: &Place, z: i32) {
    let _ = write!(
        out,
        "\x1b[{};{}H\x1b_Ga=p,i={id},p={pid},x={},y={},w={},h={},X={},Y={},z={z},C=1,q=2\x1b\\",
        rect.y + p.row + 1,
        rect.x + p.col + 1,
        p.sx,
        p.sy,
        p.w,
        p.h,
        p.xo,
        p.yo
    );
}

fn unplace(out: &mut Vec<u8>, id: u32, pid: u32) {
    let _ = write!(out, "\x1b_Ga=d,d=i,i={id},p={pid},q=2\x1b\\");
}

fn place_of(x: f32, y: f32, s: u32, w: u32, h: u32, cell: (u16, u16)) -> Place {
    let (tx, ty) = ((x - s as f32 / 2.0).round() as i32, (y - s as f32 / 2.0).round() as i32);
    let (sx, sy) = ((-tx).max(0), (-ty).max(0));
    let (ex, ey) = ((s as i32).min(w as i32 - tx), (s as i32).min(h as i32 - ty));
    let (dx, dy) = ((tx + sx).max(0) as u32, (ty + sy).max(0) as u32);
    Place {
        col: (dx / cell.0 as u32) as u16,
        row: (dy / cell.1 as u32) as u16,
        xo: dx % cell.0 as u32,
        yo: dy % cell.1 as u32,
        sx: sx as u32,
        sy: sy as u32,
        w: (ex - sx).max(1) as u32,
        h: (ey - sy).max(1) as u32,
    }
}

/// Create, replace or delete the image set when the radar rect or cell size changed.
fn sync_images(app: &mut App) -> io::Result<()> {
    let want = if app.kitty { app.image } else { None };
    let stale = app.reset_gfx
        || match (&app.gfx, want) {
            (Some(g), Some(r)) => g.rect != r || g.cell != app.cell,
            (Some(_), None) => true,
            _ => false,
        };
    if stale {
        app.buf.clear();
        delete_all(&mut app.buf);
        let mut out = stdout().lock();
        out.write_all(&app.buf)?;
        out.flush()?;
        app.gfx = None;
        app.reset_gfx = false;
    }
    let (Some(rect), None) = (want, &app.gfx) else {
        return Ok(());
    };
    let t0 = Instant::now();
    let (w, h) = rect_px(app, rect);
    let g = geo(w, h);
    let n = SWEEP_N.load(Ordering::Relaxed);
    let big = w.max(h) as f32;
    let sb = (1200.0 / big).min(1.0);
    let ss = (320.0 / big).min(1.0);
    let mut out = stdout().lock();
    let mut buf = Vec::with_capacity(1 << 18);
    let mut total = 0usize;
    let mut flush = |buf: &mut Vec<u8>, out: &mut io::StdoutLock| -> io::Result<()> {
        total += buf.len();
        out.write_all(buf)?;
        buf.clear();
        Ok(())
    };
    let (bw, bh, bg) = background(w, h, sb);
    transmit(&mut buf, BG_ID, bw, bh, &bg)?;
    let bg_bytes = buf.len();
    place_full(&mut buf, rect, BG_ID, PID_BG, 1);
    flush(&mut buf, &mut out)?;
    let (sw, sh) = (((w as f32 * ss).round() as u32).max(8), ((h as f32 * ss).round() as u32).max(8));
    let pol = polar(w, h, sw, sh);
    let mut px = Vec::new();
    let mut sweep_bytes = 0usize;
    for k in 0..n {
        wedge(&pol, g.rmax, -(k as f32 / n as f32) * TAU as f32, &mut px);
        transmit(&mut buf, SWEEP_BASE + k as u32, sw, sh, &px)?;
        sweep_bytes += buf.len();
        flush(&mut buf, &mut out)?;
    }
    let s = sprite_size(g.u);
    for id in sprite_ids() {
        transmit(&mut buf, id, s, s, &sprite_rgba(id, s, g.u))?;
    }
    flush(&mut buf, &mut out)?;
    out.flush()?;
    KITTY_USED.store(true, Ordering::Relaxed);
    let places = app.tasks.iter().map(|t| {
        let (x, y) = point_px(&g, t);
        place_of(x, y, s, w, h, app.cell)
    }).collect();
    let ms = t0.elapsed().as_millis();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open("/tmp/radar-prototype.log") {
        let _ = writeln!(f, "upload total={total}B bg={bg_bytes}B sweeps={sweep_bytes}B ({n} x {sw}x{sh}) sprites={s}px time={ms}ms image={w}x{h}");
    }
    app.gfx = Some(Gfx { rect, cell: app.cell, n, sweep: None, tasks: vec![None; app.tasks.len()], overlay: None, places });
    Ok(())
}

/// Per frame: emit placement escapes only for sprites whose quantized state changed.
fn animate(app: &mut App) -> io::Result<()> {
    let Some(mut g) = app.gfx.take() else {
        return Ok(());
    };
    let (ms, secs) = (app.ms(), app.ms() as f64 / 1000.0);
    let buf = &mut app.buf;
    buf.clear();
    let sweep = -(secs % SWEEP_SECS) / SWEEP_SECS * TAU;
    let idx = (((secs % SWEEP_SECS) / SWEEP_SECS * g.n as f64) as usize).min(g.n - 1);
    if g.sweep != Some(idx) {
        if let Some(old) = g.sweep {
            unplace(buf, SWEEP_BASE + old as u32, PID_SWEEP);
        }
        place_full(buf, g.rect, SWEEP_BASE + idx as u32, PID_SWEEP, 2);
        g.sweep = Some(idx);
    }
    let q = |v: f32| (v.clamp(0.0, 1.0) * (LEVELS - 1) as f32).round() as u32;
    let blink = q(0.5 + 0.5 * (ms as f32 * std::f32::consts::PI / 600.0).sin());
    for (i, t) in app.tasks.iter().enumerate() {
        let id = SPRITE_BASE
            + match t.phase {
                Phase::Blocked => 40 + blink,
                Phase::Abandoned => 48,
                _ => {
                    let since = ((t.angle - sweep).rem_euclid(TAU) / TAU * SWEEP_SECS) as f32;
                    (t.ring as u32 - 1) * LEVELS + q(1.0 - since / 1.2)
                }
            };
        if g.tasks[i] != Some(id) {
            if let Some(old) = g.tasks[i] {
                unplace(buf, old, PID_TASK + i as u32);
            }
            place_sprite(buf, g.rect, id, PID_TASK + i as u32, &g.places[i], 3);
            g.tasks[i] = Some(id);
        }
    }
    let pulse = q(0.5 + 0.5 * (secs * TAU / 2.4).sin() as f32);
    let want = (app.sel, SPRITE_BASE + 50 + pulse);
    if g.overlay != Some(want) {
        if g.overlay.is_some() {
            // the overlay moves with the selection: drop the old placement of the old image
            let (_, old) = g.overlay.unwrap();
            unplace(buf, old, PID_OVERLAY);
        }
        place_sprite(buf, g.rect, want.1, PID_OVERLAY, &g.places[want.0], 4);
        g.overlay = Some(want);
    }
    if !buf.is_empty() {
        let mut out = stdout().lock();
        out.write_all(buf)?;
        out.flush()?;
    }
    app.gfx = Some(g);
    Ok(())
}

// ---------------------------------------------------------------- process metrics

fn cpu_secs() -> f64 {
    // SAFETY: getrusage fills a zeroed rusage
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) };
    let t = |v: libc::timeval| v.tv_sec as f64 + v.tv_usec as f64 / 1e6;
    t(ru.ru_utime) + t(ru.ru_stime)
}

fn rss_mb() -> f64 {
    // SAFETY: proc_pidinfo writes at most size_of::<proc_taskinfo>() bytes into ti
    let mut ti: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let n = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            (&mut ti as *mut libc::proc_taskinfo).cast(),
            std::mem::size_of::<libc::proc_taskinfo>() as i32,
        )
    };
    if n > 0 {
        return ti.pti_resident_size as f64 / 1_048_576.0;
    }
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) };
    ru.ru_maxrss as f64 / 1_048_576.0
}

// ---------------------------------------------------------------- anti-aliased cell scope (AA, OCT)

const BG: (u8, u8, u8) = (10, 12, 14);
const BRAILLE: [[u16; 2]; 4] = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
// ordered-dither thresholds for the 2x4 dots of a cell
const DITHER: [[f32; 2]; 4] = [[0.5 / 8.0, 4.5 / 8.0], [6.5 / 8.0, 2.5 / 8.0], [1.5 / 8.0, 5.5 / 8.0], [7.5 / 8.0, 3.5 / 8.0]];
// Unicode 16 octants where they exist, quadrants, quarter bars and the 1FBE6/7 middle quarters for the other 26 patterns.
// Index = bits row*2+col over the 2x4 sub-cells, row-major from the top left.
const OCT: [char; 256] = ['\u{20}', '\u{1cea8}', '\u{1ceab}', '\u{1fb82}', '\u{1cd00}', '\u{2598}', '\u{1cd01}', '\u{1cd02}', '\u{1cd03}', '\u{1cd04}', '\u{259d}', '\u{1cd05}', '\u{1cd06}', '\u{1cd07}', '\u{1cd08}', '\u{2580}', '\u{1cd09}', '\u{1cd0a}', '\u{1cd0b}', '\u{1cd0c}', '\u{1fbe6}', '\u{1cd0d}', '\u{1cd0e}', '\u{1cd0f}', '\u{1cd10}', '\u{1cd11}', '\u{1cd12}', '\u{1cd13}', '\u{1cd14}', '\u{1cd15}', '\u{1cd16}', '\u{1cd17}', '\u{1cd18}', '\u{1cd19}', '\u{1cd1a}', '\u{1cd1b}', '\u{1cd1c}', '\u{1cd1d}', '\u{1cd1e}', '\u{1cd1f}', '\u{1fbe7}', '\u{1cd20}', '\u{1cd21}', '\u{1cd22}', '\u{1cd23}', '\u{1cd24}', '\u{1cd25}', '\u{1cd26}', '\u{1cd27}', '\u{1cd28}', '\u{1cd29}', '\u{1cd2a}', '\u{1cd2b}', '\u{1cd2c}', '\u{1cd2d}', '\u{1cd2e}', '\u{1cd2f}', '\u{1cd30}', '\u{1cd31}', '\u{1cd32}', '\u{1cd33}', '\u{1cd34}', '\u{1cd35}', '\u{1fb85}', '\u{1cea3}', '\u{1cd36}', '\u{1cd37}', '\u{1cd38}', '\u{1cd39}', '\u{1cd3a}', '\u{1cd3b}', '\u{1cd3c}', '\u{1cd3d}', '\u{1cd3e}', '\u{1cd3f}', '\u{1cd40}', '\u{1cd41}', '\u{1cd42}', '\u{1cd43}', '\u{1cd44}', '\u{2596}', '\u{1cd45}', '\u{1cd46}', '\u{1cd47}', '\u{1cd48}', '\u{258c}', '\u{1cd49}', '\u{1cd4a}', '\u{1cd4b}', '\u{1cd4c}', '\u{259e}', '\u{1cd4d}', '\u{1cd4e}', '\u{1cd4f}', '\u{1cd50}', '\u{259b}', '\u{1cd51}', '\u{1cd52}', '\u{1cd53}', '\u{1cd54}', '\u{1cd55}', '\u{1cd56}', '\u{1cd57}', '\u{1cd58}', '\u{1cd59}', '\u{1cd5a}', '\u{1cd5b}', '\u{1cd5c}', '\u{1cd5d}', '\u{1cd5e}', '\u{1cd5f}', '\u{1cd60}', '\u{1cd61}', '\u{1cd62}', '\u{1cd63}', '\u{1cd64}', '\u{1cd65}', '\u{1cd66}', '\u{1cd67}', '\u{1cd68}', '\u{1cd69}', '\u{1cd6a}', '\u{1cd6b}', '\u{1cd6c}', '\u{1cd6d}', '\u{1cd6e}', '\u{1cd6f}', '\u{1cd70}', '\u{1cea0}', '\u{1cd71}', '\u{1cd72}', '\u{1cd73}', '\u{1cd74}', '\u{1cd75}', '\u{1cd76}', '\u{1cd77}', '\u{1cd78}', '\u{1cd79}', '\u{1cd7a}', '\u{1cd7b}', '\u{1cd7c}', '\u{1cd7d}', '\u{1cd7e}', '\u{1cd7f}', '\u{1cd80}', '\u{1cd81}', '\u{1cd82}', '\u{1cd83}', '\u{1cd84}', '\u{1cd85}', '\u{1cd86}', '\u{1cd87}', '\u{1cd88}', '\u{1cd89}', '\u{1cd8a}', '\u{1cd8b}', '\u{1cd8c}', '\u{1cd8d}', '\u{1cd8e}', '\u{1cd8f}', '\u{2597}', '\u{1cd90}', '\u{1cd91}', '\u{1cd92}', '\u{1cd93}', '\u{259a}', '\u{1cd94}', '\u{1cd95}', '\u{1cd96}', '\u{1cd97}', '\u{2590}', '\u{1cd98}', '\u{1cd99}', '\u{1cd9a}', '\u{1cd9b}', '\u{259c}', '\u{1cd9c}', '\u{1cd9d}', '\u{1cd9e}', '\u{1cd9f}', '\u{1cda0}', '\u{1cda1}', '\u{1cda2}', '\u{1cda3}', '\u{1cda4}', '\u{1cda5}', '\u{1cda6}', '\u{1cda7}', '\u{1cda8}', '\u{1cda9}', '\u{1cdaa}', '\u{1cdab}', '\u{2582}', '\u{1cdac}', '\u{1cdad}', '\u{1cdae}', '\u{1cdaf}', '\u{1cdb0}', '\u{1cdb1}', '\u{1cdb2}', '\u{1cdb3}', '\u{1cdb4}', '\u{1cdb5}', '\u{1cdb6}', '\u{1cdb7}', '\u{1cdb8}', '\u{1cdb9}', '\u{1cdba}', '\u{1cdbb}', '\u{1cdbc}', '\u{1cdbd}', '\u{1cdbe}', '\u{1cdbf}', '\u{1cdc0}', '\u{1cdc1}', '\u{1cdc2}', '\u{1cdc3}', '\u{1cdc4}', '\u{1cdc5}', '\u{1cdc6}', '\u{1cdc7}', '\u{1cdc8}', '\u{1cdc9}', '\u{1cdca}', '\u{1cdcb}', '\u{1cdcc}', '\u{1cdcd}', '\u{1cdce}', '\u{1cdcf}', '\u{1cdd0}', '\u{1cdd1}', '\u{1cdd2}', '\u{1cdd3}', '\u{1cdd4}', '\u{1cdd5}', '\u{1cdd6}', '\u{1cdd7}', '\u{1cdd8}', '\u{1cdd9}', '\u{1cdda}', '\u{2584}', '\u{1cddb}', '\u{1cddc}', '\u{1cddd}', '\u{1cdde}', '\u{2599}', '\u{1cddf}', '\u{1cde0}', '\u{1cde1}', '\u{1cde2}', '\u{259f}', '\u{1cde3}', '\u{2586}', '\u{1cde4}', '\u{1cde5}', '\u{2588}'];

fn rgb(c: (u8, u8, u8)) -> Color {
    Color::Rgb(c.0, c.1, c.2)
}

/// Static supersampled ring layer plus per-dot polar coordinates, rebuilt only on resize.
#[derive(Default)]
struct Scope {
    w: usize,
    h: usize,
    rmax: f32,
    cx: f32,
    cy: f32,
    st_a: Vec<f32>,
    st_c: Vec<(u8, u8, u8)>,
    pr: Vec<f32>,
    pa: Vec<f32>,
}

impl Scope {
    fn resize(&mut self, w: usize, h: usize) {
        if self.w == w && self.h == h {
            return;
        }
        self.w = w;
        self.h = h;
        let (dw, dh) = (2 * w, 4 * h);
        let n = dw * dh;
        for v in [&mut self.st_a, &mut self.pr, &mut self.pa] {
            v.clear();
            v.resize(n, 0.0);
        }
        self.st_c.clear();
        self.st_c.resize(n, BG);
        // centre on a dot centre so the axes are one dot wide
        let (cx, cy) = (dw as f32 / 2.0 - 0.5, dh as f32 / 2.0 - 0.5);
        (self.cx, self.cy) = (cx, cy);
        self.rmax = ((w as f32 - 4.0).min(2.0 * h as f32 - 3.0)).max(1.0);
        let rmax = self.rmax;
        let step = rmax / 5.0;
        let colors = [xterm(242), xterm(241), xterm(240), xterm(239), xterm(238), xterm(236), xterm(84)];
        for y in 0..dh {
            for x in 0..dw {
                let i = y * dw + x;
                let (dx, dy) = (x as f32 + 0.5 - cx, cy - (y as f32 + 0.5));
                self.pr[i] = (dx * dx + dy * dy).sqrt();
                self.pa[i] = dy.atan2(dx);
                // 4x4 supersampling with true distances: rings 0..5, crosshair 5, centre mark 6
                let mut cnt = [0u8; 7];
                for sj in 0..4 {
                    for si in 0..4 {
                        let px = x as f32 + (si as f32 + 0.5) / 4.0 - cx;
                        let py = cy - (y as f32 + (sj as f32 + 0.5) / 4.0);
                        let r = (px * px + py * py).sqrt();
                        let k = (r / step).round() as i32;
                        if r <= 1.1 || (r - 3.5).abs() <= 0.3 {
                            cnt[6] += 1;
                        } else if (1..=5).contains(&k) && (r - step * k as f32).abs() <= 0.3 {
                            cnt[(k - 1) as usize] += 1;
                        } else if r <= rmax && (px.abs() <= 0.3 || py.abs() <= 0.3) {
                            cnt[5] += 1;
                        }
                    }
                }
                let (best, &most) = cnt.iter().enumerate().max_by_key(|&(_, c)| *c).unwrap();
                self.st_a[i] = most as f32 / 16.0;
                self.st_c[i] = colors[best];
            }
        }
    }
}

/// Radar scope in character cells: coverage per 2x4 sub-cell, Rgb colour fade per cell.
/// `oct` draws solid octant blocks instead of braille dots.
fn draw_scope(f: &mut Frame, app: &mut App, area: Rect, oct: bool) {
    let (w, h) = (area.width as usize, area.height as usize);
    if w < 6 || h < 3 {
        return;
    }
    let mut sc = std::mem::take(&mut app.scope);
    sc.resize(w, h);
    let ms = app.ms();
    let secs = ms as f64 / 1000.0;
    let sweep = (-(secs % SWEEP_SECS) / SWEEP_SECS * TAU) as f32;
    let (green, bright) = (xterm(84), xterm(120));
    let (dw, rmax) = (2 * w, sc.rmax);
    let buf = f.buffer_mut();
    for cy in 0..h {
        for cx in 0..w {
            let (mut bits, mut n) = (0u16, 0.0f32);
            let (mut sr, mut sg, mut sb, mut sk) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for dr in 0..4 {
                for dc in 0..2 {
                    let i = (cy * 4 + dr) * dw + cx * 2 + dc;
                    let ra = sc.st_a[i];
                    let (col, k) = if ra > 0.2 {
                        (sc.st_c[i], (ra * 1.4).min(1.0))
                    } else {
                        let r = sc.pr[i];
                        if r > rmax + 1.0 {
                            continue;
                        }
                        let off = (sc.pa[i] - sweep).rem_euclid(TAU as f32);
                        if off >= 0.61 {
                            continue;
                        }
                        let circ = (rmax + 0.5 - r).clamp(0.0, 1.0);
                        let t = 1.0 - off / 0.61;
                        let mut a = t * t * 0.5 * (0.3 + 0.7 * r / rmax) * circ;
                        let e = (1.0 - off * r / 1.2).max(0.0);
                        a += (0.95 * circ - a).max(0.0) * e;
                        let lit = if oct { a > 0.06 } else { a * 1.6 > DITHER[dr][dc] };
                        if !lit {
                            continue;
                        }
                        (mix(green, bright, e), (a * 1.8).min(1.0))
                    };
                    bits |= if oct { 1 << (dr * 2 + dc) } else { BRAILLE[dr][dc] };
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
                let ch = if oct { OCT[bits as usize] } else { char::from_u32(0x2800 + bits as u32).unwrap_or(' ') };
                cell.set_char(ch).set_fg(rgb(mix(BG, avg, (sk / n).max(0.2)))).set_bg(rgb(BG));
            }
        }
    }

    // points: soft halo, glyph with sweep afterglow, chevrons on the selection
    let (cxd, cyd) = (sc.cx, sc.cy);
    let mut order: Vec<usize> = (0..app.tasks.len()).collect();
    order.sort_by_key(|&i| i == app.sel);
    let blink = 0.5 + 0.5 * (ms as f32 * std::f32::consts::PI / 600.0).sin();
    let mut hits = Vec::with_capacity(order.len());
    for &i in &order {
        let t = &app.tasks[i];
        let r = rmax * t.ring as f32 / 5.0;
        let (px, py) = (cxd + r * t.angle.cos() as f32, cyd - r * t.angle.sin() as f32);
        let col = ((px / 2.0).floor() as i32).clamp(1, w as i32 - 2);
        let row = ((py / 4.0).floor() as i32).clamp(0, h as i32 - 1);
        let since = ((t.angle - sweep as f64).rem_euclid(TAU) / TAU * SWEEP_SECS) as f32;
        let glow = (1.0 - since / 1.2).max(0.0);
        let base = match t.phase {
            Phase::Blocked => mix(xterm(DARK_RED), xterm(RED), blink),
            Phase::Abandoned => xterm(DIM),
            _ => xterm(GLOW[t.ring as usize - 1][0]),
        };
        let tone = mix(base, (255, 255, 255), 0.5 * glow);
        for (dx, dy) in [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)] {
            let (x, y) = (col + dx, row + dy);
            if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 || t.phase == Phase::Abandoned {
                continue;
            }
            let cell = &mut buf[(area.x + x as u16, area.y + y as u16)];
            if cell.symbol() == " " {
                let k = if dx != 0 && dy != 0 { 0.08 } else { 0.14 };
                cell.set_char('\u{28ff}').set_fg(rgb(mix(BG, base, k)));
            }
        }
        let glyph = |buf: &mut ratatui::buffer::Buffer, x: i32, s: &str, color: Color| {
            let cell = &mut buf[(area.x + x as u16, area.y + row as u16)];
            cell.set_symbol(s).set_fg(color).set_bg(rgb(BG)).set_style(Style::new().add_modifier(Modifier::BOLD));
        };
        if i == app.sel {
            glyph(buf, col - 1, I_RIGHT, Color::White);
            glyph(buf, col + 1, I_LEFT, Color::White);
        }
        glyph(buf, col, t.icon(), rgb(tone));
        hits.push((area.x + col as u16, area.y + row as u16, i));
    }
    app.points.extend(hits);
    app.scope = sc;
}
