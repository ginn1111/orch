//! Frame composition: header, radar scope or Task list, inspector, message line and footer.

use ratatui::{
    layout::{Alignment, Constraint, Layout, Rect},
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, LineGauge, List, ListItem, ListState, Paragraph, Wrap},
    Frame,
};

use crate::{
    app::App,
    model::{format_elapsed, parse_iso_ms},
    scope::{self, Scope},
    theme::*,
};

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

fn badge(text: &str, color: u8) -> Span<'static> {
    Span::styled(
        format!(" {text} "),
        Style::new()
            .fg(c(16))
            .bg(c(color))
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
    let [head, body, msg, foot] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .areas(area);
    header(f, app, head);
    let (radar, info) = if body.width >= 76 {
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
    };
    scope_panel(f, app, radar);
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
    message(f, app, msg);
    footer(f, app, foot);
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
        spans.push(badge(&status.to_uppercase(), 221));
    } else if status == "Polling" {
        let frame = SPINNER[(app.clock.anim_ms / 80) as usize % SPINNER.len()];
        spans.push(badge(&format!("{frame} {status}"), 84));
    } else if !status.is_empty() {
        spans.push(Span::styled(format!("{I_CLOCK} {status}"), fg(245)));
    }
    f.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::new().bg(c(236))),
        area,
    );
}

fn scope_panel(f: &mut Frame, app: &mut App, area: Rect) {
    let block = panel(Line::from(Span::styled(
        format!(" {I_RADAR} Radar "),
        bold(255),
    )))
    .title_bottom(legend(area.width < 56));
    let inner = block.inner(area);
    f.render_widget(block, area);
    let (w, h) = (inner.width as usize, inner.height as usize);
    app.scope.resize(w, h);
    let selected = app.index();
    let placed = scope::place(&app.snap.points, &app.scope);
    if let Some(placed) = placed {
        let widget = Scope {
            cache: &app.scope,
            points: &app.snap.points,
            placed: &placed,
            selected,
            ms: app.clock.anim_ms,
        };
        f.render_widget(widget, inner);
        for p in &placed {
            let (x, y) = (inner.x + p.col, inner.y + p.row);
            app.hits.push((Rect::new(x - 1, y, 3, 1), p.idx));
        }
    } else {
        task_list(f, app, inner);
    }
}

/// Fallback when the scope cannot show every point: a scrolling list with a highlighted row.
fn task_list(f: &mut Frame, app: &mut App, area: Rect) {
    let points = &app.snap.points;
    let rows = area.height as usize;
    if rows == 0 || points.is_empty() {
        return;
    }
    let sel = app.index().unwrap_or(0);
    let start = sel
        .saturating_sub(rows / 2)
        .min(points.len().saturating_sub(rows));
    let end = (start + rows).min(points.len());
    let ms = app.clock.anim_ms;
    let items: Vec<ListItem> = points[start..end]
        .iter()
        .map(|p| {
            let tone = point_index(p, ms);
            ListItem::new(Line::from(vec![
                Span::styled(format!("{} ", icon(p)), fg(tone)),
                Span::styled(p.key.clone(), fg(252)),
                Span::styled(format!(" {}", p.phase), fg(245)),
            ]))
        })
        .collect();
    let marker = format!("{I_RIGHT} ");
    let list = List::new(items)
        .highlight_symbol(marker.as_str())
        .highlight_style(Style::new().bg(c(238)).add_modifier(Modifier::BOLD));
    let mut state = ListState::default().with_selected(Some(sel - start));
    f.render_stateful_widget(list, area, &mut state);
    for (i, idx) in (start..end).enumerate() {
        app.hits
            .push((Rect::new(area.x, area.y + i as u16, area.width, 1), idx));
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
    let tone = point_index(p, app.clock.anim_ms);
    let mut first = vec![
        Span::styled(format!("{} ", icon(p)), fg(tone)),
        Span::styled(p.key.clone(), bold(255)),
        Span::raw(" "),
        badge(&p.phase.to_uppercase(), tone),
    ];
    if p.held {
        first.push(Span::raw(" "));
        first.push(badge("HELD", 214));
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
            "Arrows or wheel select · click a point selects · q closes preview"
        } else {
            "Arrows or wheel select · click a point selects · Enter focus workspace · q stops polling"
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
            " Outer ring to centre: Wait, Build, Review, PR, Done",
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
