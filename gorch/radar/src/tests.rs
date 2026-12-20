//! Frame and input tests against Ratatui's in-memory backend.

use ratatui::{
    backend::TestBackend,
    buffer::Buffer,
    crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind},
    layout::Rect,
    Terminal,
};
use serde_json::{json, Value};

use crate::{
    app::{App, Clock},
    model::{Event, Snapshot},
    theme::{I_LEFT, I_RIGHT, RED},
    ui,
};

const DONE: &str = "\u{f00c}";
const UPPER_HALF: &str = "\u{2580}";

fn snapshot(points: Vec<Value>) -> Snapshot {
    serde_json::from_value(json!({ "status": "Poll in 42s", "message": "", "points": points }))
        .unwrap()
}

fn merged(n: usize) -> Vec<Value> {
    (0..n)
        .map(|i| json!({ "key": format!("a/{i}"), "ring": 1, "angle": 0.1 + i as f64 * 0.5, "phase": "merged" }))
        .collect()
}

fn app_with(snap: Snapshot) -> App {
    let mut app = App::default();
    app.apply(snap);
    app.take_events();
    app.clock = Clock {
        anim_ms: 1234,
        epoch_ms: 1_797_649_445_000 + 192_000,
    };
    app
}

fn draw(app: &mut App, w: u16, h: u16) -> Buffer {
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    terminal.draw(|f| ui::draw(f, app)).unwrap();
    terminal.backend().buffer().clone()
}

/// The Task board on its own, as drawn in place of the scope when the scope cannot fit every Task.
fn draw_board(app: &mut App, w: u16, h: u16) -> Buffer {
    app.hits.clear();
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    terminal
        .draw(|f| ui::board_panel(f, app, f.area()))
        .unwrap();
    terminal.backend().buffer().clone()
}

fn text(buf: &Buffer) -> String {
    (0..buf.area.height)
        .map(|y| {
            (0..buf.area.width)
                .map(|x| buf[(x, y)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn click(app: &mut App, column: u16, row: u16) {
    app.mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column,
        row,
        modifiers: KeyModifiers::NONE,
    });
}

fn key(app: &mut App, code: KeyCode) {
    app.key(KeyEvent::new(code, KeyModifiers::NONE));
}

fn task(key: &str, ring: u8, phase: &str) -> Value {
    json!({ "key": key, "ring": ring, "phase": phase })
}

/// Two Specs, one Task per stage in the first, blocked and abandoned Tasks in the second.
fn mixed() -> Vec<Value> {
    vec![
        task("auth/a-wait", 5, "waiting"),
        task("auth/b-build", 4, "implementing"),
        task("auth/c-review", 3, "reviewing"),
        task("auth/d-pr", 2, "published"),
        task("auth/e-done", 1, "merged"),
        json!({ "key": "billing/hook", "ring": 3, "phase": "blocked", "blocked": true }),
        task("billing/old", 4, "abandoned"),
    ]
}

fn row_text(buf: &Buffer, y: u16) -> String {
    (0..buf.area.width).map(|x| buf[(x, y)].symbol()).collect()
}

fn hit(app: &App, idx: usize) -> Rect {
    app.hits.iter().find(|(_, i)| *i == idx).unwrap().0
}

#[test]
fn crowded_points_stay_distinct_with_chevrons_on_the_selection() {
    for (w, h) in [(92, 24), (48, 25), (39, 20)] {
        let mut app = app_with(snapshot(merged(12)));
        key(&mut app, KeyCode::Right);
        let buf = draw(&mut app, w, h);
        assert!(text(&buf).contains("Radar"), "{w}x{h}");
        assert_eq!(app.hits.len(), 12, "{w}x{h}");
        let mut centres = std::collections::HashSet::new();
        for &(r, _) in &app.hits {
            assert_eq!(buf[(r.x + 1, r.y)].symbol(), DONE);
            assert!(centres.insert((r.x, r.y)));
        }
        let (sel, _) = app.hits.iter().find(|(_, i)| *i == 1).unwrap();
        assert_eq!(buf[(sel.x, sel.y)].symbol(), I_RIGHT);
        assert_eq!(buf[(sel.x + 2, sel.y)].symbol(), I_LEFT);
        assert!(text(&buf).contains("Task 2/12"), "{w}x{h}");
    }
}

#[test]
fn the_scope_is_solid_half_blocks_not_dot_patterns() {
    let mut app = app_with(snapshot(merged(5)));
    let buf = draw(&mut app, 92, 24);
    let (r, _) = app.hits[0];
    // inside the Radar panel: from the first scope column to the inspector
    let scope = Rect::new(1, 2, 50, 20);
    let mut blocks = 0;
    let mut colours = std::collections::HashSet::new();
    for y in scope.y..scope.bottom() {
        for x in scope.x..scope.right() {
            let cell = &buf[(x, y)];
            let s = cell.symbol();
            assert!(
                !s.chars().any(|c| ('\u{2800}'..='\u{28ff}').contains(&c)),
                "braille at {x},{y}"
            );
            if s == UPPER_HALF {
                blocks += 1;
                colours.insert(format!("{:?}{:?}", cell.fg, cell.bg));
            }
        }
    }
    assert!(blocks > 500, "{blocks}");
    // rings, disc gradient, crosshair, sweep and halos give many distinct pixel pairs
    assert!(colours.len() > 40, "{}", colours.len());
    // a glyph cell takes one background colour from the scope behind it
    assert!(matches!(
        buf[(r.x + 1, r.y)].bg,
        ratatui::style::Color::Rgb(..)
    ));
}

#[test]
fn the_sweep_moves_between_frames() {
    let mut app = app_with(snapshot(merged(3)));
    app.clock.anim_ms = 0;
    let a = draw(&mut app, 92, 24);
    app.clock.anim_ms = 2000;
    let b = draw(&mut app, 92, 24);
    let changed = (0..24u16)
        .flat_map(|y| (0..92u16).map(move |x| (x, y)))
        .filter(|&(x, y)| a[(x, y)].fg != b[(x, y)].fg || a[(x, y)].bg != b[(x, y)].bg)
        .count();
    assert!(changed > 50, "{changed}");
}

#[test]
fn clicking_a_point_or_its_chevron_cells_selects_it() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 92, 24);
    let r = hit(&app, 5);
    click(&mut app, r.x + 1, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/5".into())]);
    let r = hit(&app, 7);
    click(&mut app, r.x, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/7".into())]);
    let r = hit(&app, 8);
    click(&mut app, r.x + 2, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/8".into())]);
    click(&mut app, r.x + 1, r.y);
    assert!(app.take_events().is_empty());
}

#[test]
fn clicks_on_empty_scope_inspector_and_borders_change_nothing() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 92, 24);
    for (x, y) in [(2, 3), (1, 1), (0, 5), (80, 5), (91, 23), (60, 2)] {
        click(&mut app, x, y);
    }
    assert!(app.take_events().is_empty());
    assert_eq!(app.selected.as_deref(), Some("a/0"));
}

#[test]
fn the_board_replaces_a_scope_too_small_for_every_task() {
    let mut app = app_with(snapshot(merged(60)));
    key(&mut app, KeyCode::Right);
    app.take_events();
    let buf = draw(&mut app, 30, 14);
    let shown = text(&buf);
    assert!(shown.contains("Task board") && !shown.contains("Radar"), "{shown}");
    let sel = hit(&app, 1);
    assert_eq!(buf[(sel.x, sel.y)].symbol(), "\u{258c}");
    let &(r, other) = app.hits.iter().find(|(_, i)| *i != 1).unwrap();
    click(&mut app, r.x + 4, r.y);
    assert_eq!(app.take_events(), vec![Event::Select(format!("a/{other}"))]);
}

#[test]
fn tasks_are_grouped_under_their_spec_with_merged_counts() {
    let mut app = app_with(snapshot(mixed()));
    let shown = text(&draw_board(&mut app, 120, 24));
    let auth = shown.find("auth").unwrap();
    let billing = shown.find("billing").unwrap();
    assert!(auth < shown.find("a-wait").unwrap() && shown.find("e-done").unwrap() < billing);
    assert!(shown.contains("1/5 merged") && shown.contains("0/2 merged"));
    assert_eq!(app.hits.len(), 7);
    let ys: Vec<u16> = (0..7).map(|i| hit(&app, i).y).collect();
    assert!(ys.windows(2).all(|w| w[0] < w[1]));
    // the spec header sits between the two groups
    assert!(ys[5] - ys[4] >= 2);
}

#[test]
fn stage_badges_and_pipelines_follow_the_lifecycle() {
    let mut app = app_with(snapshot(mixed()));
    let buf = draw_board(&mut app, 120, 24);
    for (i, (name, filled)) in [
        ("Wait", 1),
        ("Build", 2),
        ("Review", 3),
        ("PR", 4),
        ("Done", 5),
    ]
    .into_iter()
    .enumerate()
    {
        let line = row_text(&buf, hit(&app, i).y);
        assert!(line.contains(name), "{line}");
        assert_eq!(line.matches('\u{25b0}').count(), filled, "{line}");
        assert_eq!(line.matches('\u{25b1}').count(), 5 - filled, "{line}");
    }
}

#[test]
fn the_selected_row_is_marked_and_highlighted() {
    let mut app = app_with(snapshot(mixed()));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Down);
    let buf = draw_board(&mut app, 120, 24);
    let sel = hit(&app, 2);
    let other = hit(&app, 3);
    assert_eq!(buf[(sel.x, sel.y)].symbol(), "\u{258c}");
    assert_eq!(buf[(other.x, other.y)].symbol(), " ");
    assert_ne!(buf[(sel.x + 6, sel.y)].bg, buf[(other.x + 6, other.y)].bg);
}

#[test]
fn blocked_tasks_pulse_red_and_keep_their_stage() {
    let mut app = app_with(snapshot(mixed()));
    let mut reds = std::collections::HashSet::new();
    for ms in [0, 300, 600, 900] {
        app.clock.anim_ms = ms;
        let buf = draw_board(&mut app, 120, 24);
        let r = hit(&app, 5);
        let line = row_text(&buf, r.y);
        assert!(line.contains("decision pending"), "{line}");
        // still on its last observed stage: three of five segments
        assert_eq!(line.matches('\u{25b0}').count(), 3, "{line}");
        let icon = (r.x..r.right())
            .find(|&x| buf[(x, r.y)].symbol() == "\u{f071}")
            .unwrap();
        let ratatui::style::Color::Rgb(red, g, b) = buf[(icon, r.y)].fg else {
            panic!()
        };
        assert!(red > g && red > b);
        reds.insert(red);
    }
    assert!(reds.len() > 1, "the red does not pulse");
}

#[test]
fn abandoned_tasks_are_crossed_out_and_dimmed() {
    let mut app = app_with(snapshot(mixed()));
    let buf = draw_board(&mut app, 120, 24);
    let r = hit(&app, 6);
    let line = row_text(&buf, r.y);
    assert!(
        line.contains('\u{d7}') && line.contains("abandoned"),
        "{line}"
    );
    let x = line.chars().position(|ch| ch == 'o').unwrap() as u16;
    let cell = &buf[(x, r.y)];
    assert!(cell
        .modifier
        .contains(ratatui::style::Modifier::CROSSED_OUT));
    assert_eq!(cell.fg, crate::theme::c(crate::theme::DIM));
}

#[test]
fn narrow_panes_put_the_inspector_below_the_scope() {
    let mut app = app_with(snapshot(mixed()));
    let buf = draw(&mut app, 60, 30);
    let shown = text(&buf);
    let board_y = shown.lines().position(|l| l.contains("Radar")).unwrap();
    let info_y = shown.lines().position(|l| l.contains("Task 1/7")).unwrap();
    assert!(info_y > board_y);
    assert_eq!(app.hits.len(), 7);
    let wide = draw(&mut app, 120, 30);
    let (board, info) = (
        text(&wide)
            .lines()
            .position(|l| l.contains("Radar"))
            .unwrap(),
        text(&wide)
            .lines()
            .position(|l| l.contains("Task 1/7"))
            .unwrap(),
    );
    assert_eq!(board, info);
}

#[test]
fn clicking_a_row_selects_that_task_and_only_selects() {
    let mut app = app_with(snapshot(mixed()));
    draw_board(&mut app, 120, 24);
    let r = hit(&app, 3);
    click(&mut app, r.x + 10, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("auth/d-pr".into())]);
    click(&mut app, r.right() - 1, r.y);
    assert!(app.take_events().is_empty());
    let r = hit(&app, 6);
    click(&mut app, r.x, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("billing/old".into())]);
}

#[test]
fn clicks_on_board_headers_and_borders_change_nothing() {
    let mut app = app_with(snapshot(mixed()));
    draw_board(&mut app, 120, 24);
    let first = hit(&app, 0);
    let billing = hit(&app, 5).y - 1;
    for (x, y) in [
        (2, first.y - 1),
        (2, billing),
        (0, first.y),
        (119, first.y),
        (119, 23),
    ] {
        click(&mut app, x, y);
    }
    assert!(app.take_events().is_empty());
    assert_eq!(app.selected.as_deref(), Some("auth/a-wait"));
}

#[test]
fn the_board_scrolls_to_keep_the_selection_visible() {
    let mut app = app_with(snapshot(merged(30)));
    draw_board(&mut app, 120, 14);
    assert!(app.hits.len() < 30);
    assert_eq!(app.hits[0].1, 0);
    for _ in 0..20 {
        key(&mut app, KeyCode::Down);
    }
    let buf = draw_board(&mut app, 120, 14);
    let r = hit(&app, 20);
    assert!(row_text(&buf, r.y).contains("20"));
    assert!(app.hits.iter().all(|&(r, _)| r.bottom() <= 14));
    // a click lands on the row drawn there after scrolling
    let r = hit(&app, 18);
    click(&mut app, r.x + 3, r.y);
    assert_eq!(app.selected.as_deref(), Some("a/18"));
    // wrapping to the first Task scrolls back up to its Spec header
    app.selected = Some("a/29".into());
    draw_board(&mut app, 120, 14);
    key(&mut app, KeyCode::Down);
    let shown = text(&draw_board(&mut app, 120, 14));
    assert_eq!(app.selected.as_deref(), Some("a/0"));
    assert!(shown.contains("0/30 merged"));
}

#[test]
fn wheel_cycles_and_wraps() {
    let mut app = app_with(snapshot(merged(3)));
    let wheel = |app: &mut App, kind| {
        app.mouse(MouseEvent {
            kind,
            column: 3,
            row: 3,
            modifiers: KeyModifiers::NONE,
        })
    };
    wheel(&mut app, MouseEventKind::ScrollUp);
    assert_eq!(app.selected.as_deref(), Some("a/2"));
    wheel(&mut app, MouseEventKind::ScrollDown);
    assert_eq!(app.selected.as_deref(), Some("a/0"));
    assert_eq!(
        app.take_events(),
        vec![Event::Select("a/2".into()), Event::Select("a/0".into())]
    );
}

#[test]
fn tiny_panes_ask_to_expand() {
    let mut app = app_with(snapshot(merged(3)));
    let buf = draw(&mut app, 15, 5);
    assert!(text(&buf).contains("Expand pane"));
    assert!(app.hits.is_empty());
}

#[test]
fn every_size_draws_inside_the_buffer() {
    let mut app = app_with(snapshot(merged(12)));
    for (w, h) in [
        (1, 1),
        (24, 9),
        (23, 30),
        (76, 9),
        (75, 40),
        (200, 60),
        (24, 200),
    ] {
        draw(&mut app, w, h);
    }
    let mut empty = app_with(snapshot(vec![]));
    let buf = draw(&mut empty, 60, 14);
    assert!(text(&buf).contains("No Tasks yet"));
}

#[test]
fn control_characters_never_reach_the_buffer() {
    let mut snap = snapshot(vec![json!({
        "key": "a\u{1b}[2J/\u{7}1", "ring": 3, "phase": "re\u{1b}view",
        "title": "T\u{9b}itle\nline", "branch": "b\u{0}r",
    })]);
    snap.message = "\u{1b}]0;owned\u{7}hello\r\nworld".into();
    let mut app = app_with(snap);
    let buf = draw(&mut app, 100, 30);
    for y in 0..buf.area.height {
        for x in 0..buf.area.width {
            assert!(!buf[(x, y)].symbol().chars().any(char::is_control));
        }
    }
    let shown = text(&buf);
    assert!(shown.contains("a[2J/1"));
    assert!(shown.contains("]0;ownedhelloworld"));
}

#[test]
fn selection_survives_reorder_and_falls_back_to_the_first_point() {
    let mut app = app_with(snapshot(merged(4)));
    key(&mut app, KeyCode::Right);
    key(&mut app, KeyCode::Right);
    app.take_events();
    let mut reordered = merged(4);
    reordered.reverse();
    app.apply(snapshot(reordered));
    assert_eq!(app.selected.as_deref(), Some("a/2"));
    assert!(app.take_events().is_empty());
    let mut rest = merged(4);
    rest.remove(2);
    app.apply(snapshot(rest));
    assert_eq!(app.selected.as_deref(), Some("a/0"));
    assert_eq!(app.take_events(), vec![Event::Select("a/0".into())]);
}

#[test]
fn a_seeded_selection_is_taken_without_an_event() {
    let mut snap = snapshot(merged(3));
    snap.selected = Some("a/1".into());
    let mut app = App::default();
    app.apply(snap);
    assert_eq!(app.selected.as_deref(), Some("a/1"));
    assert!(app.take_events().is_empty());
}

#[test]
fn keys_cycle_focus_and_quit() {
    let mut app = app_with(snapshot(merged(3)));
    key(&mut app, KeyCode::Left);
    assert_eq!(app.selected.as_deref(), Some("a/2"));
    key(&mut app, KeyCode::Enter);
    assert_eq!(
        app.take_events(),
        vec![Event::Select("a/2".into()), Event::Focus("a/2".into())]
    );
    app.key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL));
    assert!(app.quit);
    assert_eq!(app.take_events(), vec![Event::Quit(true)]);
}

#[test]
fn help_replaces_the_message_line() {
    let mut app = app_with(snapshot(merged(2)));
    key(&mut app, KeyCode::Char('?'));
    assert!(text(&draw(&mut app, 100, 30)).contains("Enter focus workspace"));
    app.snap.preview = true;
    assert!(text(&draw(&mut app, 100, 30)).contains("q closes preview"));
}

#[test]
fn a_held_blocked_run_shows_badges_summary_and_loop_gauge() {
    let snap = snapshot(vec![json!({
        "key": "billing/webhook", "ring": 3, "blocked": true, "phase": "blocked", "held": true,
        "title": "Handle duplicate payments", "loop": 2, "limit": 3, "deps": ["billing/invoice"],
        "step": { "agent": "Codex", "role": "review", "attempt": 2, "startedAt": "2026-12-19T03:04:05Z" },
        "prUrl": "https://example.org/pull/42", "branch": "feat/webhook",
        "block": { "kind": "decision", "summary": "Retry the failed webhook?" },
    })]);
    let mut app = app_with(snap);
    let buf = draw(&mut app, 100, 30);
    let shown = text(&buf);
    for needle in [
        "BLOCKED",
        "HELD",
        "Handle duplicate payments",
        "Retry the failed webhook?",
        "loop 2/3",
        "Codex · review #2 · 3m12s",
        "#42",
        "billing/invoice",
        "feat/webhook",
        "Task 1/1",
    ] {
        assert!(shown.contains(needle), "missing {needle}");
    }
    let (y, line) = shown
        .lines()
        .enumerate()
        .find(|(_, l)| l.contains("Retry the"))
        .unwrap();
    let x = line[..line.find("Retry the").unwrap()].chars().count() as u16;
    assert_eq!(buf[(x, y as u16)].fg, crate::theme::c(RED));
}

#[test]
fn errors_use_the_warning_line_and_notices_the_info_line() {
    let mut snap = snapshot(merged(2));
    snap.message = "!State unavailable: boom".into();
    let mut app = app_with(snap);
    let buf = draw(&mut app, 100, 30);
    let shown = text(&buf);
    assert!(shown.contains("\u{f071} State unavailable: boom"));
    let (y, line) = shown
        .lines()
        .enumerate()
        .find(|(_, l)| l.contains("State unavailable"))
        .unwrap();
    let x = line.chars().position(|c| c == 'S').unwrap() as u16;
    assert_eq!(buf[(x, y as u16)].fg, crate::theme::c(RED));
    app.snap.message = "Sample Task, no live workspace".into();
    assert!(text(&draw(&mut app, 100, 30)).contains("\u{f05a} Sample Task, no live workspace"));
}
