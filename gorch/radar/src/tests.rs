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

#[test]
fn crowded_points_stay_distinct_with_chevrons_on_the_selection() {
    for (w, h) in [(92, 24), (48, 25), (39, 20)] {
        let mut app = app_with(snapshot(merged(12)));
        key(&mut app, KeyCode::Right);
        let buf = draw(&mut app, w, h);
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
fn clicking_a_point_or_its_chevron_cells_selects_it() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 92, 24);
    let (r, _) = *app.hits.iter().find(|(_, i)| *i == 5).unwrap();
    click(&mut app, r.x + 1, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/5".into())]);
    let (r, _) = *app.hits.iter().find(|(_, i)| *i == 7).unwrap();
    click(&mut app, r.x, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/7".into())]);
    let (r, _) = *app.hits.iter().find(|(_, i)| *i == 8).unwrap();
    click(&mut app, r.x + 2, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/8".into())]);
}

#[test]
fn clicking_the_selected_point_only_selects() {
    let mut app = app_with(snapshot(merged(3)));
    draw(&mut app, 92, 24);
    let (r, _) = *app.hits.iter().find(|(_, i)| *i == 0).unwrap();
    click(&mut app, r.x + 1, r.y);
    click(&mut app, r.x + 1, r.y);
    assert!(app.take_events().is_empty());
}

#[test]
fn clicks_on_empty_space_inspector_and_borders_change_nothing() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 92, 24);
    for (x, y) in [(2, 3), (1, 1), (0, 5), (80, 5), (91, 23), (60, 2)] {
        click(&mut app, x, y);
    }
    assert!(app.take_events().is_empty());
    assert_eq!(app.selected.as_deref(), Some("a/0"));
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
fn list_fallback_highlights_the_selected_row_and_takes_clicks() {
    let mut app = app_with(snapshot(merged(12)));
    key(&mut app, KeyCode::Right);
    key(&mut app, KeyCode::Right);
    app.take_events();
    let buf = draw(&mut app, 30, 10);
    assert!(!app.hits.is_empty());
    let (row, _) = *app.hits.iter().find(|(_, i)| *i == 2).unwrap();
    let line: String = (row.x..row.right())
        .map(|x| buf[(x, row.y)].symbol())
        .collect();
    assert!(line.contains("a/2"), "{line}");
    let other = app.hits.iter().find(|(_, i)| *i != 2).unwrap().0;
    assert_ne!(buf[(row.x + 3, row.y)].bg, buf[(other.x + 3, other.y)].bg);
    let (target, _) = *app.hits.iter().find(|(_, i)| *i == 1).unwrap();
    click(&mut app, target.x + 4, target.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/1".into())]);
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
        "key": "a\u{1b}[2J/\u{7}1", "ring": 3, "angle": 1.0, "phase": "re\u{1b}view",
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
        "key": "billing/webhook", "ring": 3, "angle": 2.0, "blocked": true, "phase": "blocked", "held": true,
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
    let x = line.chars().position(|c| c == 'R').unwrap() as u16;
    assert_eq!(buf[(x, y as u16)].fg, crate::theme::c(RED));
    // the pulse picks one of two reds, never the idle ring colour
    let (r, _) = app.hits[0];
    assert!(matches!(
        buf[(r.x + 1, r.y)].fg,
        ratatui::style::Color::Rgb(..)
    ));
    let _ = Rect::default();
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
