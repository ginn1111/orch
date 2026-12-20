//! Frame composition: header, radar scope (or the Task board when the scope cannot fit every Task),
//! inspector, message line and footer.

use ratatui::{
    layout::{Alignment, Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{
        Block, BorderType, LineGauge, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState,
        Wrap,
    },
    Frame,
};

use crate::{
    app::App,
    model::{format_elapsed, parse_iso_ms, Point},
    scope::{self, Scope},
    theme::*,
};

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

pub(crate) fn badge(text: &str, color: Color) -> Span<'static> {
    Span::styled(
        format!(" {text} "),
        Style::new()
            .fg(c(16))
            .bg(color)
            .add_modifier(Modifier::BOLD),
    )
}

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

pub fn draw(f: &mut Frame, app: &mut App) {
    app.hits.clear();
    let area = f.area();
    if area.width < 24 || area.height < 9 {
        let lines = vec![
            Line::from(Span::styled(format!("{I_EXPAND} Expand pane"), bold(221))),
            Line::from(Span::styled(format!("{I_QUIT} q quit"), fg(245))),
        ];
        f.render_widget(Paragraph::new(lines).alignment(Alignment::Center), area);
        return;
    }
    // PROTOTYPE: variants 1.. replace the whole frame; the switcher floats over every variant.
    if app.variant > 0 {
        crate::prototype::draw(f, app);
        return;
    }
    let [head, body, msg, foot] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);
    header(f, app, head);
    let (main, info) = split(body);
    scope_panel(f, app, main);
    inspector_panel(f, app, info);
    message(f, app, msg);
    footer(f, app, foot);
    crate::prototype::switcher(f, app);
}

/// Main view and inspector: side by side in wide panes, inspector below in narrow ones.
fn split(body: Rect) -> (Rect, Rect) {
    if body.width >= 76 {
        let [a, b] = Layout::horizontal([
            Constraint::Min(10),
            Constraint::Length((body.width * 40 / 100).min(46)),
        ])
        .areas(body);
        (a, b)
    } else {
        let [a, b] = Layout::vertical([
            Constraint::Min(3),
            Constraint::Length((body.height / 2).min(7)),
        ])
        .areas(body);
        (a, b)
    }
}

fn inspector_panel(f: &mut Frame, app: &App, info: Rect) {
    let n = app.snap.points.len();
    let title = match app.index() {
        Some(i) => format!(" Task {}/{n} ", i + 1),
        None => " Tasks ".into(),
    };
    let block = panel(Line::from(Span::styled(title, bold(255))));
    let inner = block.inner(info);
    f.render_widget(block, info);
    inspector(
        f,
        app,
        Rect {
            x: inner.x + 1,
            width: inner.width.saturating_sub(2),
            ..inner
        },
    );
}

fn header(f: &mut Frame, app: &App, area: Rect) {
    let n = app.snap.points.len();
    let mut spans = vec![
        Span::styled(
            format!(" {I_RADAR} gorch radar "),
            Style::new()
                .fg(c(16))
                .bg(c(84))
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            format!("  {n} {}  ", if n == 1 { "Task" } else { "Tasks" }),
            fg(252),
        ),
    ];
    let status = &app.snap.status;
    if app.snap.preview {
        spans.push(badge(&status.to_uppercase(), c(221)));
    } else if status == "Polling" {
        let frame = SPINNER[(app.clock.anim_ms / 80) as usize % SPINNER.len()];
        spans.push(badge(&format!("{frame} {status}"), c(84)));
    } else if !status.is_empty() {
        spans.push(Span::styled(format!("{I_CLOCK} {status}"), fg(245)));
    }
    f.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::new().bg(c(236))),
        area,
    );
}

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

/// The radar, or the Task board in its place when the scope is too small to show every Task apart.
fn scope_panel(f: &mut Frame, app: &mut App, area: Rect) {
    let block = panel(Line::from(Span::styled(
        format!(" {I_RADAR} Radar "),
        bold(255),
    )))
    .title_bottom(legend(area.width < 56));
    let inner = block.inner(area);
    app.scope.resize(inner.width as usize, inner.height as usize);
    let Some(placed) = scope::place(&app.snap.points, &app.scope) else {
        board_panel(f, app, area);
        return;
    };
    f.render_widget(block, area);
    f.render_widget(
        Scope {
            cache: &app.scope,
            points: &app.snap.points,
            placed: &placed,
            selected: app.index(),
            ms: app.clock.anim_ms,
        },
        inner,
    );
    for p in &placed {
        let (x, y) = (inner.x + p.col, inner.y + p.row);
        app.hits.push((Rect::new(x - 1, y, 3, 1), p.idx));
    }
}

pub(crate) fn board_panel(f: &mut Frame, app: &mut App, area: Rect) {
    let block = panel(Line::from(Span::styled(
        format!(" {I_BOARD} Task board "),
        bold(255),
    )))
    .title_bottom(legend(area.width < 56));
    let inner = block.inner(area);
    f.render_widget(block, area);
    let height = (inner.height as usize).saturating_sub(1);
    if height == 0 || app.snap.points.is_empty() {
        let hint = Line::from(Span::styled(" Waiting for a Shaped Spec", fg(245)));
        f.render_widget(Paragraph::new(hint), inner);
        return;
    }
    let rows = rows(&app.snap.points);
    let sel = app
        .index()
        .and_then(|i| rows.iter().position(|r| *r == Row::Task(i)))
        .unwrap_or(0);
    app.scroll = scroll_to(app.scroll, sel, &rows, height);
    let width = inner.width as usize;
    let cols = cols(width);
    let end = (app.scroll + height).min(rows.len());
    let mut lines = vec![table_head(&cols)];
    for (n, row) in rows[app.scroll..end].iter().enumerate() {
        match *row {
            Row::Spec { first, done, total } => lines.push(spec_line(
                spec_of(&app.snap.points[first].key),
                done,
                total,
                width,
            )),
            Row::Task(i) => {
                let y = inner.y + 1 + n as u16;
                app.hits.push((Rect::new(inner.x, y, inner.width, 1), i));
                lines.push(task_line(
                    app,
                    &app.snap.points[i],
                    app.index() == Some(i),
                    &cols,
                ));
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

fn dim_row<'a>(label: &'a str, value: String, color: u8) -> Line<'a> {
    Line::from(vec![
        Span::styled(format!("{label:<7}"), fg(245)),
        Span::styled(value, fg(color)),
    ])
}

fn inspector(f: &mut Frame, app: &App, area: Rect) {
    let Some(p) = app.point() else {
        let lines = vec![
            Line::from(Span::styled("No Tasks yet", bold(252))),
            Line::from(Span::styled("Waiting for a Shaped Spec", fg(245))),
        ];
        f.render_widget(Paragraph::new(lines), area);
        return;
    };
    let tone = tone(p, app.clock.anim_ms);
    let mut first = vec![
        Span::styled(format!("{} ", icon(p)), Style::new().fg(tone)),
        Span::styled(p.key.clone(), bold(255)),
        Span::raw(" "),
        badge(&p.phase.to_uppercase(), tone),
    ];
    if p.held {
        first.push(Span::raw(" "));
        first.push(badge("HELD", c(214)));
    }
    let mut head = vec![Line::from(first)];
    if let Some(title) = &p.title {
        head.push(Line::from(Span::styled(title.clone(), fg(252))));
    }
    if let Some(block) = &p.block {
        let kind = if block.kind.is_empty() {
            String::new()
        } else {
            format!(" ({})", block.kind)
        };
        head.push(Line::from(Span::styled(
            format!("{I_WARN} {}{kind}", block.summary),
            bold(RED),
        )));
    }
    if let Some(step) = &p.step {
        let elapsed = step
            .started_at
            .as_deref()
            .and_then(parse_iso_ms)
            .map(|t| format!(" · {}", format_elapsed(app.clock.epoch_ms - t)))
            .unwrap_or_default();
        let value = format!(
            "{} · {} #{}{elapsed}",
            step.agent,
            step.role,
            step.attempt.unwrap_or(1)
        );
        head.push(dim_row("agent", value, 252));
    }
    let mut tail = vec![];
    if let Some(url) = &p.pr_url {
        let number = url.rsplit('/').next().unwrap_or(url);
        tail.push(dim_row("PR", format!("#{number}  {url}"), 177));
    }
    let deps = if p.deps.is_empty() {
        "none".to_string()
    } else {
        p.deps.join(", ")
    };
    tail.push(dim_row("deps", deps, 252));
    if let Some(branch) = &p.branch {
        tail.push(dim_row("branch", branch.clone(), 252));
    }
    let gauge = p.limit.filter(|&l| l > 0);
    let wrapped: usize = head
        .iter()
        .map(|l| l.width().div_ceil(area.width.max(1) as usize).max(1))
        .sum();
    let parts = Layout::vertical([
        Constraint::Length(wrapped as u16),
        Constraint::Length(1),
        Constraint::Min(0),
    ])
    .split(area);
    f.render_widget(Paragraph::new(head).wrap(Wrap { trim: true }), parts[0]);
    match gauge {
        Some(limit) => f.render_widget(
            LineGauge::default()
                .label(format!("loop {}/{limit} ", p.loops))
                .ratio((p.loops as f64 / limit as f64).clamp(0.0, 1.0))
                .filled_style(fg(221))
                .unfilled_style(fg(238)),
            parts[1],
        ),
        None => f.render_widget(
            Paragraph::new(dim_row("loop", p.loops.to_string(), 252)),
            parts[1],
        ),
    }
    f.render_widget(Paragraph::new(tail).wrap(Wrap { trim: true }), parts[2]);
}

fn message(f: &mut Frame, app: &App, area: Rect) {
    let line = if app.help {
        let text = if app.snap.preview {
            "Arrows or wheel select · click a Task selects · q closes preview"
        } else {
            "Arrows or wheel select · click a Task selects · Enter focus workspace · q stops polling"
        };
        Line::from(vec![
            Span::styled(format!(" {I_INFO} "), fg(81)),
            Span::styled(text, fg(252)),
        ])
    } else if let Some(error) = app.snap.message.strip_prefix('!') {
        Line::from(vec![
            Span::styled(format!(" {I_WARN} "), bold(RED)),
            Span::styled(error.trim_start().to_string(), fg(RED)),
        ])
    } else if !app.snap.message.is_empty() {
        Line::from(vec![
            Span::styled(format!(" {I_INFO} "), fg(81)),
            Span::styled(app.snap.message.clone(), fg(255)),
        ])
    } else {
        Line::from(Span::styled(
            " Stages: Wait, Build, Review, PR, Done · blocked Tasks pulse red · \u{d7} abandoned",
            fg(245),
        ))
    };
    f.render_widget(Paragraph::new(line), area);
}

fn footer(f: &mut Frame, app: &App, area: Rect) {
    let mut hints = vec![("\u{2190}\u{2192}", "select")];
    if !app.snap.preview {
        hints.push(("Enter", "focus"));
    }
    hints.extend([("?", "help"), ("q", "quit")]);
    let short = area.width < 60;
    let mut spans = vec![Span::raw(" ")];
    for (key, label) in hints {
        spans.push(Span::styled(format!(" {key} "), fg(255).bg(c(238))));
        spans.push(if short {
            Span::raw(" ")
        } else {
            Span::styled(format!(" {label}  "), fg(245))
        });
    }
    f.render_widget(Paragraph::new(Line::from(spans)), area);
}
