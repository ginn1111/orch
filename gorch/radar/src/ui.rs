//! Frame composition: header, the radar scope beside (or above) the attention strip, a stage count
//! bar, key hints and the message line. The Task board takes the scope's place when the scope cannot
//! fit every Task apart.

use std::cmp::Reverse;

use ratatui::{
    layout::{Alignment, Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState},
    Frame,
};

use crate::{
    app::{App, Look},
    kitty,
    model::{format_elapsed, parse_iso_ms, Point},
    scope::{self, put_text, Beam},
    theme::*,
};

/// A Task running one step this long without finishing is stale.
const STALE_MS: i64 = 20 * 60_000;
const SEL_BG: u8 = 236;

fn panel(title: Line<'static>) -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(fg(240))
        .title(title)
}

fn legend(compact: bool) -> Line<'static> {
    let mut spans = vec![Span::raw(" ")];
    for (name, icon, color) in STAGES {
        spans.push(Span::styled(format!("{icon} "), fg(color)));
        spans.push(Span::styled(
            if compact {
                " ".to_string()
            } else {
                format!("{name}  ")
            },
            fg(245),
        ));
    }
    Line::from(spans)
}

// ---------- ASCII chrome ----------

const SEP: &str = " - ";

/// `fit` with an ASCII ellipsis.
fn cut(s: &str, w: usize) -> String {
    fit(s, w).replace('\u{2026}', "~")
}

fn chip(text: &str, color: Color) -> Span<'static> {
    Span::styled(
        format!("[{text}]"),
        Style::new().fg(color).add_modifier(Modifier::BOLD),
    )
}

fn section(text: String, color: u8, width: usize) -> Line<'static> {
    let used = text.chars().count() + 1;
    Line::from(vec![
        Span::styled("-- ", fg(RULE)),
        Span::styled(text, bold(color)),
        Span::raw(" "),
        Span::styled("-".repeat(width.saturating_sub(used + 3)), fg(RULE)),
    ])
}

fn sel_style(line: Line<'static>, selected: bool) -> Line<'static> {
    if selected {
        line.style(Style::new().bg(c(SEL_BG)))
    } else {
        line
    }
}

fn marker(selected: bool, t: Color) -> Span<'static> {
    Span::styled(
        if selected { "> " } else { "  " },
        Style::new().fg(t).add_modifier(Modifier::BOLD),
    )
}

// ---------- attention model ----------

/// Why a Task needs the user, most urgent first.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(crate) enum Why {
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
    p.step
        .as_ref()?
        .started_at
        .as_deref()
        .and_then(parse_iso_ms)
        .map(|t| epoch - t)
}

fn age(p: &Point, epoch: i64) -> String {
    elapsed(p, epoch).map(format_elapsed).unwrap_or_default()
}

pub(crate) fn why(p: &Point, epoch: i64) -> Option<Why> {
    if matches!(p.phase.as_str(), "abandoned" | "merged") {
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

/// Strip order: the headline Tasks first, then everything else by key.
pub(crate) struct Queue {
    /// Indices into the snapshot.
    pub order: Vec<usize>,
    /// How many of `order` are headline Tasks.
    pub head: usize,
    /// Nothing needs the user; the headline Tasks are the running steps.
    pub clear: bool,
}

/// The headline Tasks are the ones that need the user, by urgency then longest-waiting first; when
/// none do, every running step (longest first).
pub(crate) fn order(points: &[Point], epoch: i64) -> Queue {
    let mut order: Vec<usize> = (0..points.len())
        .filter(|&i| why(&points[i], epoch).is_some())
        .collect();
    let clear = order.is_empty();
    if clear {
        order = (0..points.len())
            .filter(|&i| {
                points[i].step.is_some()
                    && !matches!(points[i].phase.as_str(), "merged" | "abandoned")
            })
            .collect();
    }
    order.sort_by_key(|&i| {
        (
            why(&points[i], epoch),
            Reverse(elapsed(&points[i], epoch).unwrap_or(0)),
        )
    });
    let head = order.len();
    let mut rest = vec![true; points.len()];
    for &i in &order {
        rest[i] = false;
    }
    order.extend((0..points.len()).filter(|&i| rest[i]));
    Queue { order, head, clear }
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
            .map(|b| {
                if b.kind.is_empty() {
                    b.summary.clone()
                } else {
                    format!("{}: {}", b.kind, b.summary)
                }
            })
            .unwrap_or_else(|| "decision pending".into()),
        Why::Held => format!("held{SEP}{}", p.title.clone().unwrap_or_default()),
        Why::Loop => format!(
            "review loop {}/{}{SEP}the next failure escalates",
            p.loops,
            p.limit.unwrap_or(0)
        ),
        Why::Stale => format!("{}{SEP}running {}", step_text(p), age(p, epoch)),
    }
}

/// Name labels next to the headline Tasks on the scope, in their attention colour.
fn attention_labels(pts: &[Point], q: &Queue, epoch: i64) -> Vec<(usize, u8)> {
    if q.clear {
        return vec![];
    }
    q.order[..q.head]
        .iter()
        .map(|&i| (i, why(&pts[i], epoch).map_or(252, Why::color)))
        .collect()
}

// ---------- frame ----------

pub fn draw(f: &mut Frame, app: &mut App) {
    app.hits.clear();
    let area = f.area();
    if area.width < 24 || area.height < 9 {
        let lines = vec![
            Line::from(Span::styled("Expand pane", bold(221))),
            Line::from(Span::styled("q quit", fg(245))),
        ];
        f.render_widget(Paragraph::new(lines).alignment(Alignment::Center), area);
        return;
    }
    // The frame reads the Tasks while mutating the rest of `app`, so hold them separately.
    let sel = app.index();
    let pts = std::mem::take(&mut app.snap.points);
    frame(f, app, &pts, sel);
    app.snap.points = pts;
}

fn frame(f: &mut Frame, app: &mut App, pts: &[Point], sel: Option<usize>) {
    let epoch = app.clock.epoch_ms;
    let q = order(pts, epoch);
    let [head, body, bar, key, msg] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(f.area());
    header(f, app, pts, head, &q);
    let labels = attention_labels(pts, &q, epoch);
    if body.width >= 100 {
        let sw = (body.height * 2 + 8).min(body.width * 58 / 100);
        let [s, _, st] = Layout::horizontal([
            Constraint::Length(sw),
            Constraint::Length(2),
            Constraint::Min(30),
        ])
        .areas(body);
        draw_scope(f, app, pts, sel, s, &labels);
        strip(f, app, pts, sel, st, &q);
    } else {
        // Title, two rows per headline Task, a gap and the four-line selection.
        let need = (1 + 2 * q.head.max(1) + 6) as u16;
        let sh = if body.height < 16 {
            body.height
        } else {
            need.min(body.height.saturating_sub(10))
        };
        let [st, s] = Layout::vertical([Constraint::Length(sh), Constraint::Min(0)]).areas(body);
        strip(
            f,
            app,
            pts,
            sel,
            Rect {
                x: st.x + 1,
                width: st.width.saturating_sub(2),
                ..st
            },
            &q,
        );
        if s.height >= 8 {
            draw_scope(f, app, pts, sel, s, &labels);
        }
    }
    f.render_widget(Paragraph::new(count_bar(pts)), bar);
    f.render_widget(Paragraph::new(keys(app.snap.preview)), key);
    message(f, app, msg);
}

/// Milliseconds per sweep turn: the poll interval, 20s until the controller says.
fn period_ms(app: &App) -> u64 {
    let s = if app.snap.poll_secs > 0 {
        app.snap.poll_secs
    } else {
        20
    };
    s as u64 * 1000
}

fn header(f: &mut Frame, app: &App, pts: &[Point], area: Rect, q: &Queue) {
    let mut spans = vec![
        Span::styled(" (o) gorch radar ", bold(84)),
        Span::styled(format!("| {} Tasks | ", pts.len()), fg(250)),
    ];
    if q.clear {
        spans.push(Span::styled("OK all clear", bold(84)));
    } else {
        spans.push(Span::styled(format!("* {} need you", q.head), bold(RED)));
    }
    let p = period_ms(app);
    let left = (p - app.clock.anim_ms % p).div_ceil(1000);
    let right = if app.snap.preview {
        format!("PREVIEW{SEP}next poll {left}s ")
    } else {
        format!("{} ", app.snap.status)
    };
    f.render_widget(Paragraph::new(Line::from(spans)), area);
    f.render_widget(
        Paragraph::new(Line::from(Span::styled(right, fg(245)))).alignment(Alignment::Right),
        area,
    );
}

fn count_bar(pts: &[Point]) -> Line<'static> {
    let mut n = [0usize; 6];
    for p in pts.iter().filter(|p| p.phase != "abandoned") {
        n[if p.blocked { 5 } else { stage(p) }] += 1;
    }
    let mut spans = vec![Span::raw(" ")];
    for (i, (name, _, color)) in STAGES.iter().enumerate() {
        let off = n[i] == 0;
        spans.push(Span::styled(
            format!("{} ", STAGE_LETTERS[i]),
            if off { fg(RULE) } else { bold(*color) },
        ));
        spans.push(Span::styled(
            format!("{name} "),
            fg(if off { RULE } else { 245 }),
        ));
        spans.push(Span::styled(
            format!("{}    ", n[i]),
            if off { fg(RULE) } else { bold(255) },
        ));
    }
    Line::from(spans)
}

fn keys(preview: bool) -> Line<'static> {
    let mut items = vec![("Up/Dn", "strip"), ("Lt/Rt", "scope")];
    if !preview {
        items.push(("Enter", "focus"));
    }
    items.extend([("s", "look"), ("?", "help"), ("q", "quit")]);
    let mut spans = vec![Span::raw(" ")];
    for (key, label) in items {
        spans.push(Span::styled(format!("[{key}]"), bold(255)));
        spans.push(Span::styled(format!(" {label}  "), fg(245)));
    }
    Line::from(spans)
}

fn message(f: &mut Frame, app: &App, area: Rect) {
    let line = if app.help {
        let text = if app.snap.preview {
            "Up/Down strip - Left/Right or wheel scope - click selects - s look - q closes preview"
        } else {
            "Up/Down strip - Left/Right or wheel scope - click selects - Enter focus workspace - s look - q stops polling"
        };
        Line::from(vec![
            Span::styled(" ? ", fg(81)),
            Span::styled(text, fg(252)),
        ])
    } else if let Some(error) = app.snap.message.strip_prefix('!') {
        Line::from(vec![
            Span::styled(" ! ", bold(RED)),
            Span::styled(error.trim_start().to_string(), fg(RED)),
        ])
    } else if !app.snap.message.is_empty() {
        Line::from(vec![
            Span::styled(" i ", fg(81)),
            Span::styled(app.snap.message.clone(), fg(255)),
        ])
    } else {
        Line::from(Span::styled(
            " Letters mark each Task's stage - ! blocked, pulsing red - x abandoned",
            fg(245),
        ))
    };
    f.render_widget(Paragraph::new(line), area);
}

// ---------- scope ----------

/// Spec names in order, one per run of Tasks (Tasks arrive sorted by key).
fn specs(pts: &[Point]) -> Vec<&str> {
    let mut out: Vec<&str> = vec![];
    for p in pts {
        let s = spec_of(&p.key);
        if out.last() != Some(&s) {
            out.push(s);
        }
    }
    out
}

/// Spec names just outside the rim, at the middle of each sector.
fn spec_labels(
    buf: &mut ratatui::buffer::Buffer,
    outer: Rect,
    disc: Rect,
    rmax: f32,
    names: &[&str],
    look: Look,
) {
    let n = names.len();
    if n < 2 {
        return;
    }
    let (cx, cy) = (disc.width as f32 / 2.0, disc.height as f32);
    for (s, name) in names.iter().enumerate() {
        let m = std::f32::consts::TAU * (s as f32 + 0.5) / n as f32;
        let px = cx + (rmax + 2.0) * m.sin();
        let py = cy - (rmax + 1.5) * m.cos();
        let col = disc.x as i32 + px.floor() as i32;
        let row = (disc.y as i32 + (py / 2.0).floor() as i32)
            .clamp(outer.y as i32, outer.bottom() as i32 - 1);
        let label = match look {
            Look::Kitty => name.to_uppercase(),
            Look::Ascii => format!("<{name}>"),
        };
        let len = label.chars().count() as i32;
        let x = if m.sin() > 0.3 {
            col
        } else if m.sin() < -0.3 {
            col - len
        } else {
            col - len / 2
        };
        let x = x.clamp(outer.x as i32, outer.right() as i32 - len);
        put_text(buf, x, row, &label, xterm(108), false);
    }
}

/// The scope in `outer`, or the board when it cannot place every Task. `labels` name Tasks on the scope.
fn draw_scope(
    f: &mut Frame,
    app: &mut App,
    pts: &[Point],
    sel: Option<usize>,
    outer: Rect,
    labels: &[(usize, u8)],
) {
    let disc = Rect {
        x: outer.x + 1,
        y: outer.y + 1,
        width: outer.width.saturating_sub(2),
        height: outer.height.saturating_sub(2),
    };
    if disc.width < 8 || disc.height < 4 {
        return;
    }
    app.scope.resize(disc.width as usize, disc.height as usize);
    let Some(placed) = scope::place(pts, &app.scope) else {
        board_panel(f, app, pts, sel, outer);
        return;
    };
    let names = specs(pts);
    let ms = app.clock.anim_ms;
    let beam = Beam::at(ms, period_ms(app));
    match app.look {
        Look::Kitty => {
            // The disc cells stay blank: the image shows through under the text layer.
            let dots = placed
                .iter()
                .map(|pl| {
                    let p = &pts[pl.idx];
                    kitty::Dot {
                        col: pl.col,
                        row: pl.row,
                        // Steady colours: a pulse would force a dots upload every frame.
                        rgb: tone_rgb(p, 600),
                        blocked: p.blocked,
                        selected: Some(pl.idx) == sel,
                    }
                })
                .collect();
            app.kitty.req = Some(kitty::Request {
                disc,
                cx: app.scope.cx,
                cy: app.scope.cy,
                rmax: app.scope.rmax,
                sectors: names.len(),
                sweep: beam.angle,
                dots,
            });
            spec_labels(
                f.buffer_mut(),
                outer,
                disc,
                app.scope.rmax,
                &names,
                app.look,
            );
        }
        Look::Ascii => {
            let buf = f.buffer_mut();
            scope::paint_ascii(buf, disc, &app.scope, names.len(), beam);
            spec_labels(buf, outer, disc, app.scope.rmax, &names, app.look);
            scope::points_ascii(buf, disc, pts, &placed, sel, ms, beam);
        }
    }
    let buf = f.buffer_mut();
    for &(idx, color) in labels {
        let Some(pl) = placed.iter().find(|p| p.idx == idx) else {
            continue;
        };
        let name = format!(" {} ", name_of(&pts[idx].key));
        let len = name.chars().count() as i32;
        let mut x = (disc.x + pl.col) as i32 + 2;
        if x + len > disc.right() as i32 {
            x = (disc.x + pl.col) as i32 - 1 - len;
        }
        put_text(buf, x, (disc.y + pl.row) as i32, &name, xterm(color), true);
    }
    for p in &placed {
        app.hits
            .push((Rect::new(disc.x + p.col - 1, disc.y + p.row, 3, 1), p.idx));
    }
}

// ---------- attention strip ----------

fn head_item(
    p: &Point,
    w: Option<Why>,
    selected: bool,
    width: usize,
    ms: u64,
    epoch: i64,
) -> Vec<Line<'static>> {
    let t = tone(p, ms);
    let (label, label_c) = match w {
        Some(w) => (w.label().to_string(), c(w.color())),
        None => (
            p.step
                .as_ref()
                .map(|s| s.role.to_uppercase())
                .unwrap_or_default(),
            t,
        ),
    };
    let a = age(p, epoch);
    let label = format!("[{label}]");
    let right = if a.is_empty() || w.is_some_and(|w| w != Why::Stale) {
        format!(" {label} ")
    } else {
        format!(" {label} {a} ")
    };
    let key_w = width.saturating_sub(4 + right.chars().count());
    let l1 = Line::from(vec![
        marker(selected, t),
        Span::styled(
            format!("{} ", letter(p)),
            Style::new().fg(t).add_modifier(Modifier::BOLD),
        ),
        Span::styled(cut(&p.key, key_w), bold(if selected { 255 } else { 252 })),
        Span::styled(right, Style::new().fg(label_c).add_modifier(Modifier::BOLD)),
    ]);
    let text = match w {
        None => format!(
            "{}{SEP}{}",
            step_text(p),
            p.title.clone().unwrap_or_default()
        ),
        Some(w) => reason(p, w, epoch),
    };
    let l2 = Line::from(vec![
        Span::raw("    "),
        Span::styled(
            cut(&text, width.saturating_sub(4)),
            fg(if w == Some(Why::Blocked) { 210 } else { 245 }),
        ),
    ]);
    vec![sel_style(l1, selected), sel_style(l2, selected)]
}

fn other_line(p: &Point, selected: bool, width: usize, ms: u64) -> Line<'static> {
    let t = tone(p, ms);
    let name = if p.phase == "abandoned" {
        "gone"
    } else {
        STAGES[stage(p)].0
    };
    sel_style(
        Line::from(vec![
            marker(selected, t),
            Span::styled(
                format!("{} ", letter(p)),
                Style::new().fg(t).add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                cut(&p.key, width.saturating_sub(12)),
                fg(if selected { 255 } else { 245 }),
            ),
            Span::styled(cut(name, 8), Style::new().fg(t)),
        ]),
        selected,
    )
}

fn detail_lines(p: &Point, width: usize, ms: u64, epoch: i64) -> Vec<Line<'static>> {
    let t = tone(p, ms);
    let mut v = vec![
        section("selected".into(), 245, width),
        Line::from(vec![
            Span::styled(
                format!("{} ", letter(p)),
                Style::new().fg(t).add_modifier(Modifier::BOLD),
            ),
            Span::styled(p.key.clone(), bold(255)),
            Span::raw(" "),
            chip(&p.phase.to_uppercase(), t),
        ]),
    ];
    if let Some(title) = &p.title {
        v.push(Line::from(Span::styled(cut(title, width), fg(252))));
    }
    let (s, col) = status_text(p, epoch);
    let mut facts = vec![s];
    if let Some(l) = p.limit {
        facts.push(format!("loop {}/{l}", p.loops));
    }
    if !p.deps.is_empty() {
        facts.push(format!("deps {}", p.deps.join(", ")));
    }
    v.push(Line::from(Span::styled(
        cut(&facts.join(SEP), width),
        fg(col),
    )));
    v
}

/// The headline Tasks with their reason, then as many of the rest as fit, then the selection's details.
fn strip(f: &mut Frame, app: &mut App, pts: &[Point], sel: Option<usize>, area: Rect, q: &Queue) {
    let (w, h) = (area.width as usize, area.height as usize);
    let (epoch, ms) = (app.clock.epoch_ms, app.clock.anim_ms);
    let n = q.head;
    let mut rows: Vec<(Line<'static>, Option<usize>)> = vec![];
    let title = if q.clear {
        format!("OK ALL CLEAR{SEP}in flight {n}")
    } else {
        format!("* NEEDS YOU  {n}")
    };
    rows.push((section(title, if q.clear { 84 } else { RED }, w), None));
    for &i in &q.order[..n] {
        for l in head_item(&pts[i], why(&pts[i], epoch), sel == Some(i), w, ms, epoch) {
            rows.push((l, Some(i)));
        }
    }
    if n == 0 {
        rows.push((Line::from(Span::styled("  nothing running", fg(245))), None));
    }
    let detail = sel
        .map(|i| detail_lines(&pts[i], w, ms, epoch))
        .unwrap_or_default();
    let room = h.saturating_sub(rows.len() + detail.len() + 1);
    if room >= 3 && q.order.len() > n {
        rows.push((Line::raw(""), None));
        rows.push((section("everything else".into(), 245, w), None));
        for &i in q.order[n..].iter().take(room - 2) {
            rows.push((other_line(&pts[i], sel == Some(i), w, ms), Some(i)));
        }
    }
    rows.push((Line::raw(""), None));
    rows.extend(detail.into_iter().map(|l| (l, None)));
    rows.truncate(h);
    for (k, (_, hit)) in rows.iter().enumerate() {
        if let Some(i) = hit {
            app.hits
                .push((Rect::new(area.x, area.y + k as u16, area.width, 1), *i));
        }
    }
    f.render_widget(
        Paragraph::new(rows.into_iter().map(|(l, _)| l).collect::<Vec<_>>()),
        area,
    );
}

// ---------- board ----------

/// One line of the board: a Spec header or a Task (index into the snapshot).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Row {
    Spec {
        first: usize,
        done: usize,
        total: usize,
    },
    Task(usize),
}

pub(crate) fn spec_of(key: &str) -> &str {
    key.split('/').next().unwrap_or(key)
}

pub(crate) fn name_of(key: &str) -> &str {
    key.split_once('/').map_or(key, |(_, name)| name)
}

/// Tasks arrive sorted by key, so each Spec is one contiguous run.
pub fn rows(points: &[Point]) -> Vec<Row> {
    let mut out = Vec::with_capacity(points.len() + 4);
    let mut i = 0;
    while i < points.len() {
        let spec = spec_of(&points[i].key);
        let run = points[i..]
            .iter()
            .take_while(|p| spec_of(&p.key) == spec)
            .count();
        let done = points[i..i + run]
            .iter()
            .filter(|p| p.phase == "merged")
            .count();
        out.push(Row::Spec {
            first: i,
            done,
            total: run,
        });
        out.extend((i..i + run).map(Row::Task));
        i += run;
    }
    out
}

/// Truncate with an ellipsis or pad with spaces to exactly `w` cells.
pub(crate) fn fit(s: &str, w: usize) -> String {
    let n = s.chars().count();
    if n <= w {
        format!("{s}{}", " ".repeat(w - n))
    } else if w == 0 {
        String::new()
    } else {
        let mut t: String = s.chars().take(w - 1).collect();
        t.push('\u{2026}');
        t
    }
}

/// Keep the selected row visible, bringing its Spec header along when it is the first Task.
fn scroll_to(scroll: usize, sel: usize, rows: &[Row], height: usize) -> usize {
    let mut top = sel;
    if sel > 0 && matches!(rows[sel - 1], Row::Spec { .. }) {
        top = sel - 1;
    }
    let mut scroll = scroll;
    if top < scroll {
        scroll = top;
    } else if sel >= scroll + height {
        scroll = sel + 1 - height;
    }
    scroll.min(rows.len().saturating_sub(height))
}

pub(crate) fn status_text(p: &Point, epoch_ms: i64) -> (String, u8) {
    if p.phase == "abandoned" {
        return ("abandoned".into(), DIM);
    }
    if p.blocked {
        let text = if p.phase == "blocking" {
            "applying decision"
        } else {
            "decision pending"
        };
        return (text.into(), RED);
    }
    if p.held {
        return ("held".into(), 214);
    }
    let pr = p
        .pr_url
        .as_deref()
        .map(|u| format!("#{}", u.rsplit('/').next().unwrap_or(u)));
    if p.phase == "merged" {
        return (
            format!("merged {}", pr.unwrap_or_default())
                .trim_end()
                .into(),
            245,
        );
    }
    if let Some(step) = &p.step {
        let elapsed = step
            .started_at
            .as_deref()
            .and_then(parse_iso_ms)
            .map(|t| format!(" {}", format_elapsed(epoch_ms - t)))
            .unwrap_or_default();
        return (format!("{} {}{elapsed}", step.agent, step.role), 252);
    }
    if let Some(pr) = pr {
        return (format!("PR {pr}"), 177);
    }
    match p.deps.first() {
        Some(dep) if p.ring == 5 => (format!("needs {}", name_of(dep)), 245),
        _ => (p.phase.clone(), 245),
    }
}

struct Cols {
    stage_name: bool,
    name: usize,
    status: usize,
}

fn cols(width: usize) -> Cols {
    let stage_name = width >= 36;
    let fixed = if stage_name { 18 } else { 11 };
    let avail = width.saturating_sub(fixed);
    let status = if avail >= 40 {
        (avail * 2 / 5).min(28)
    } else {
        0
    };
    Cols {
        stage_name,
        name: avail - status,
        status,
    }
}

fn table_head(cols: &Cols) -> Line<'static> {
    let stage = if cols.stage_name {
        fit("STAGE", 8)
    } else {
        " ".into()
    };
    let mut text = format!("  {stage} {}  {}", fit("STEPS", 5), fit("TASK", cols.name));
    if cols.status > 0 {
        text.push_str(&fit("STATUS", cols.status));
    }
    Line::from(Span::styled(text, fg(RULE)))
}

fn spec_line(slug: &str, done: usize, total: usize, width: usize) -> Line<'static> {
    let head = format!(" {I_SPEC} {slug} ");
    let count = format!(" {done}/{total} merged ");
    let used = head.chars().count() + count.chars().count();
    let rule = "\u{2500}".repeat(width.saturating_sub(used));
    Line::from(vec![
        Span::styled(head, bold(255)),
        Span::styled(count, fg(245)),
        Span::styled(rule, fg(RULE)),
    ])
}

fn task_line(app: &App, p: &Point, selected: bool, cols: &Cols) -> Line<'static> {
    let tone = tone(p, app.clock.anim_ms);
    let abandoned = p.phase == "abandoned";
    let mut name_style = Style::new().fg(if abandoned { c(DIM) } else { c(252) });
    if abandoned {
        name_style = name_style.add_modifier(Modifier::CROSSED_OUT);
    }
    if selected {
        name_style =
            name_style
                .add_modifier(Modifier::BOLD)
                .fg(if abandoned { c(DIM) } else { c(255) });
    }
    let mut spans = vec![
        Span::styled(
            if selected { "\u{258c} " } else { "  " },
            Style::new().fg(tone),
        ),
        Span::styled(icon(p), Style::new().fg(tone)),
    ];
    if cols.stage_name {
        spans.push(Span::styled(
            format!(" {}", fit(STAGES[stage(p)].0, 6)),
            Style::new().fg(tone),
        ));
    }
    let filled = 6 - p.ring.clamp(1, 5) as usize;
    let on = Style::new().fg(tone);
    spans.push(Span::raw(" "));
    spans.push(Span::styled("\u{25b0}".repeat(filled), on));
    spans.push(Span::styled("\u{25b1}".repeat(5 - filled), fg(RULE)));
    spans.push(Span::raw("  "));
    spans.push(Span::styled(fit(name_of(&p.key), cols.name), name_style));
    if cols.status > 0 {
        let (text, color) = status_text(p, app.clock.epoch_ms);
        let style = if p.blocked {
            Style::new().fg(tone)
        } else {
            fg(color)
        };
        spans.push(Span::styled(fit(&text, cols.status), style));
    }
    let line = Line::from(spans);
    if selected {
        line.style(Style::new().bg(c(SELECTED_BG)))
    } else {
        line
    }
}

pub(crate) fn board_panel(
    f: &mut Frame,
    app: &mut App,
    pts: &[Point],
    sel: Option<usize>,
    area: Rect,
) {
    let block = panel(Line::from(Span::styled(
        format!(" {I_BOARD} Task board "),
        bold(255),
    )))
    .title_bottom(legend(area.width < 56));
    let inner = block.inner(area);
    f.render_widget(block, area);
    let height = (inner.height as usize).saturating_sub(1);
    if height == 0 || pts.is_empty() {
        let hint = Line::from(Span::styled(" Waiting for a Shaped Spec", fg(245)));
        f.render_widget(Paragraph::new(hint), inner);
        return;
    }
    let rows = rows(pts);
    let at = sel
        .and_then(|i| rows.iter().position(|r| *r == Row::Task(i)))
        .unwrap_or(0);
    app.scroll = scroll_to(app.scroll, at, &rows, height);
    let width = inner.width as usize;
    let cols = cols(width);
    let end = (app.scroll + height).min(rows.len());
    let mut lines = vec![table_head(&cols)];
    for (n, row) in rows[app.scroll..end].iter().enumerate() {
        match *row {
            Row::Spec { first, done, total } => {
                lines.push(spec_line(spec_of(&pts[first].key), done, total, width));
            }
            Row::Task(i) => {
                let y = inner.y + 1 + n as u16;
                app.hits.push((Rect::new(inner.x, y, inner.width, 1), i));
                lines.push(task_line(app, &pts[i], sel == Some(i), &cols));
            }
        }
    }
    f.render_widget(Paragraph::new(lines), inner);
    if rows.len() > height {
        let track = Rect::new(area.right() - 1, inner.y + 1, 1, height as u16);
        let mut state = ScrollbarState::new(rows.len() - height).position(app.scroll);
        let bar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .track_symbol(Some("\u{2502}"))
            .thumb_symbol("\u{2503}")
            .style(fg(RULE))
            .thumb_style(fg(245));
        f.render_stateful_widget(bar, track, &mut state);
    }
}
