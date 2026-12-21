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
    app::{App, Clock, Look},
    model::{Event, Snapshot},
    theme::RED,
    ui,
};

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
    // ASCII so frames never ask for kitty images.
    app.look = Look::Ascii;
    app.clock = Clock {
        anim_ms: 1234,
        epoch_ms: 1_797_649_445_000 + 192_000,
    };
    app
}

fn draw(app: &mut App, w: u16, h: u16) -> Buffer {
    app.kitty.req = None;
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    terminal.draw(|f| ui::draw(f, app)).unwrap();
    terminal.backend().buffer().clone()
}

/// The Task board on its own, as drawn in place of the scope when the scope cannot fit every Task.
fn draw_board(app: &mut App, w: u16, h: u16) -> Buffer {
    app.hits.clear();
    let sel = app.index();
    let pts = std::mem::take(&mut app.snap.points);
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    terminal
        .draw(|f| ui::board_panel(f, app, &pts, sel, f.area()))
        .unwrap();
    app.snap.points = pts;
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

/// A Task's three-cell hit region on the scope (the strip's rows span the whole strip).
fn scope_hit(app: &App, idx: usize) -> Rect {
    app.hits
        .iter()
        .find(|(r, i)| *i == idx && r.width == 3)
        .unwrap()
        .0
}

fn scope_hits(app: &App) -> Vec<Rect> {
    app.hits
        .iter()
        .filter(|(r, _)| r.width == 3)
        .map(|&(r, _)| r)
        .collect()
}

#[test]
fn crowded_points_stay_distinct_with_brackets_on_the_selection() {
    for (w, h) in [(120, 30), (100, 24), (92, 32)] {
        let mut app = app_with(snapshot(merged(12)));
        key(&mut app, KeyCode::Right);
        let buf = draw(&mut app, w, h);
        let hits = scope_hits(&app);
        assert_eq!(hits.len(), 12, "{w}x{h}");
        let mut centres = std::collections::HashSet::new();
        for r in &hits {
            assert_eq!(buf[(r.x + 1, r.y)].symbol(), "D");
            assert!(centres.insert((r.x, r.y)));
        }
        let sel = scope_hit(&app, 1);
        assert_eq!(buf[(sel.x, sel.y)].symbol(), "[");
        assert_eq!(buf[(sel.x + 2, sel.y)].symbol(), "]");
        assert!(text(&buf).contains("a/1"), "{w}x{h}");
    }
}

#[test]
fn the_sweep_moves_between_frames() {
    let mut app = app_with(snapshot(merged(3)));
    app.clock.anim_ms = 0;
    let a = draw(&mut app, 120, 30);
    app.clock.anim_ms = 2000;
    let b = draw(&mut app, 120, 30);
    let changed = (0..30u16)
        .flat_map(|y| (0..120u16).map(move |x| (x, y)))
        .filter(|&(x, y)| a[(x, y)] != b[(x, y)])
        .count();
    assert!(changed > 20, "{changed}");
}

#[test]
fn clicking_a_point_or_its_bracket_cells_selects_it() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 120, 30);
    let r = scope_hit(&app, 5);
    click(&mut app, r.x + 1, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/5".into())]);
    let r = scope_hit(&app, 7);
    click(&mut app, r.x, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/7".into())]);
    let r = scope_hit(&app, 8);
    click(&mut app, r.x + 2, r.y);
    assert_eq!(app.take_events(), vec![Event::Select("a/8".into())]);
    click(&mut app, r.x + 1, r.y);
    assert!(app.take_events().is_empty());
}

#[test]
fn clicking_a_strip_row_selects_that_task() {
    let mut app = app_with(snapshot(mixed()));
    draw(&mut app, 120, 30);
    let (r, _) = *app
        .hits
        .iter()
        .find(|(r, i)| *i == 5 && r.width > 3)
        .unwrap();
    click(&mut app, r.x + 6, r.y);
    assert_eq!(
        app.take_events(),
        vec![Event::Select("billing/hook".into())]
    );
}

#[test]
fn clicks_on_empty_space_chrome_and_gaps_change_nothing() {
    let mut app = app_with(snapshot(merged(12)));
    draw(&mut app, 120, 30);
    // header, strip title, the gap between scope and strip, the scope's outer edge, bottom rows
    for (x, y) in [
        (5, 0),
        (70, 1),
        (60, 5),
        (61, 5),
        (0, 10),
        (5, 27),
        (5, 28),
        (5, 29),
        (119, 29),
    ] {
        click(&mut app, x, y);
    }
    assert!(app.take_events().is_empty());
    assert_eq!(app.selected.as_deref(), Some("a/0"));
}

#[test]
fn the_board_replaces_a_scope_too_small_for_every_task() {
    let mut app = app_with(snapshot(merged(400)));
    key(&mut app, KeyCode::Right);
    app.take_events();
    let buf = draw(&mut app, 60, 30);
    let shown = text(&buf);
    assert!(shown.contains("Task board"), "{shown}");
    assert!(scope_hits(&app).is_empty());
    let top = shown
        .lines()
        .position(|l| l.contains("Task board"))
        .unwrap() as u16;
    let on_board = |r: &Rect| r.y > top;
    let &(sel, _) = app
        .hits
        .iter()
        .find(|(r, i)| *i == 1 && on_board(r))
        .unwrap();
    assert_eq!(buf[(sel.x, sel.y)].symbol(), "\u{258c}");
    let &(r, other) = app
        .hits
        .iter()
        .find(|(r, i)| *i != 1 && on_board(r))
        .unwrap();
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
    let mut app = app_with(snapshot(mixed()));
    for (w, h) in [
        (1, 1),
        (24, 9),
        (23, 30),
        (76, 9),
        (75, 40),
        (99, 30),
        (100, 9),
        (100, 12),
        (200, 60),
        (24, 200),
    ] {
        draw(&mut app, w, h);
    }
    let mut empty = app_with(snapshot(vec![]));
    let buf = draw(&mut empty, 60, 24);
    assert!(text(&buf).contains("all clear"));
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
    assert!(text(&draw(&mut app, 120, 30)).contains("Enter focus workspace"));
    app.snap.preview = true;
    assert!(text(&draw(&mut app, 120, 30)).contains("q closes preview"));
}

#[test]
fn the_footer_lists_the_keys_and_hides_enter_in_preview() {
    let mut app = app_with(snapshot(merged(2)));
    let shown = text(&draw(&mut app, 120, 30));
    for hint in [
        "[Up/Dn] strip",
        "[Lt/Rt] scope",
        "[Enter] focus",
        "[s] look",
        "[?] help",
        "[q] quit",
    ] {
        assert!(shown.contains(hint), "missing {hint}");
    }
    app.snap.preview = true;
    assert!(!text(&draw(&mut app, 120, 30)).contains("[Enter]"));
}

#[test]
fn a_blocked_run_shows_its_reason_and_the_selection_details() {
    let snap = snapshot(vec![json!({
        "key": "billing/webhook", "ring": 3, "blocked": true, "phase": "blocked", "held": true,
        "title": "Handle duplicate payments", "loop": 2, "limit": 3, "deps": ["billing/invoice"],
        "step": { "agent": "Codex", "role": "review", "attempt": 2, "startedAt": "2026-12-19T03:04:05Z" },
        "prUrl": "https://example.org/pull/42", "branch": "feat/webhook",
        "block": { "kind": "decision", "summary": "Retry the failed webhook?" },
    })]);
    let mut app = app_with(snap);
    let buf = draw(&mut app, 120, 30);
    let shown = text(&buf);
    for needle in [
        "* 1 need you",
        "[BLOCKED]",
        "decision: Retry the failed webhook?",
        "Handle duplicate payments",
        "loop 2/3",
        "deps billing/invoice",
    ] {
        assert!(shown.contains(needle), "missing {needle}");
    }
    let (y, line) = shown
        .lines()
        .enumerate()
        .find(|(_, l)| l.contains("[BLOCKED]"))
        .unwrap();
    let x = line.chars().position(|c| c == '[').unwrap() as u16;
    assert_eq!(buf[(x, y as u16)].fg, crate::theme::c(RED));
}

fn running(key: &str, started: &str, extra: Value) -> Value {
    let mut t = json!({
        "key": key, "ring": 4, "phase": "implementing",
        "step": { "agent": "Codex", "role": "build", "attempt": 1, "startedAt": started },
    });
    t.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    t
}

#[test]
fn attention_orders_blocked_then_held_then_loop_max_then_stale() {
    let fresh = "2026-12-19T03:04:05Z";
    let snap = snapshot(vec![
        running("a/fine", fresh, json!({})),
        running("a/stale", "2026-12-19T02:04:05Z", json!({})),
        running("a/loop", fresh, json!({ "loop": 3, "limit": 3 })),
        running("a/held", fresh, json!({ "held": true })),
        running(
            "a/blocked",
            fresh,
            json!({ "blocked": true, "phase": "blocked" }),
        ),
        json!({ "key": "a/merged", "ring": 1, "phase": "merged", "held": true }),
    ]);
    let mut app = app_with(snap);
    let q = ui::order(&app.snap.points, app.clock.epoch_ms);
    assert!(!q.clear);
    assert_eq!(q.order, vec![4, 3, 2, 1, 0, 5]);
    assert_eq!(q.head, 4);
    let shown = text(&draw(&mut app, 120, 30));
    let at = |k: &str| shown.find(k).unwrap_or_else(|| panic!("missing {k}"));
    let (b, h, l, s) = (
        at("[BLOCKED]"),
        at("[HELD]"),
        at("[LOOP MAX]"),
        at("[STALE]"),
    );
    assert!(b < h && h < l && l < s, "{shown}");
}

#[test]
fn an_all_clear_lists_the_running_steps_longest_first() {
    let snap = snapshot(vec![
        running("a/new", "2026-12-19T03:04:05Z", json!({})),
        running("a/old", "2026-12-19T03:00:05Z", json!({})),
        task("a/idle", 5, "waiting"),
    ]);
    let mut app = app_with(snap);
    let q = ui::order(&app.snap.points, app.clock.epoch_ms);
    assert!(q.clear);
    assert_eq!((q.order, q.head), (vec![1, 0, 2], 2));
    let shown = text(&draw(&mut app, 120, 30));
    assert!(
        shown.contains("OK all clear") && shown.contains("ALL CLEAR"),
        "{shown}"
    );
}

#[test]
fn up_and_down_follow_the_strip_order_and_left_right_the_scope_order() {
    let mut app = app_with(snapshot(mixed()));
    // strip order: the blocked Task first, then the rest by key
    key(&mut app, KeyCode::Up);
    assert_eq!(app.selected.as_deref(), Some("billing/hook"));
    key(&mut app, KeyCode::Down);
    assert_eq!(app.selected.as_deref(), Some("auth/a-wait"));
    key(&mut app, KeyCode::Down);
    assert_eq!(app.selected.as_deref(), Some("auth/b-build"));
    key(&mut app, KeyCode::Right);
    assert_eq!(app.selected.as_deref(), Some("auth/c-review"));
    key(&mut app, KeyCode::Left);
    assert_eq!(app.selected.as_deref(), Some("auth/b-build"));
}

#[test]
fn s_toggles_the_look_and_the_ascii_look_asks_for_no_images() {
    let mut app = app_with(snapshot(merged(3)));
    assert_eq!(app.look, Look::Ascii);
    draw(&mut app, 120, 30);
    assert!(app.kitty.req.is_none());
    key(&mut app, KeyCode::Char('s'));
    assert_eq!(app.look, Look::Kitty);
    draw(&mut app, 120, 30);
    assert!(app.kitty.req.is_some());
    key(&mut app, KeyCode::Char('s'));
    assert_eq!(app.look, Look::Ascii);
    draw(&mut app, 120, 30);
    assert!(app.kitty.req.is_none());
}

#[test]
fn errors_use_the_warning_line_and_notices_the_info_line() {
    let mut snap = snapshot(merged(2));
    snap.message = "!State unavailable: boom".into();
    let mut app = app_with(snap);
    let buf = draw(&mut app, 100, 30);
    let shown = text(&buf);
    assert!(shown.contains("! State unavailable: boom"));
    let (y, line) = shown
        .lines()
        .enumerate()
        .find(|(_, l)| l.contains("State unavailable"))
        .unwrap();
    let x = line.chars().position(|c| c == 'S').unwrap() as u16;
    assert_eq!(buf[(x, y as u16)].fg, crate::theme::c(RED));
    app.snap.message = "Sample Task, no live workspace".into();
    assert!(text(&draw(&mut app, 100, 30)).contains("i Sample Task, no live workspace"));
}

#[test]
fn sweep_trail_tracks_the_arm_across_the_wrap() {
    use crate::kitty::{sweep_frames, FRAMES, SUB, SWEEP};
    use std::f32::consts::{PI, TAU};
    let steps = FRAMES * SUB * 8;
    for i in 0..steps {
        // The arm turns clockwise from 12 o'clock.
        let turn = i as f32 / steps as f32;
        let frames = sweep_frames(PI / 2.0 - TAU * turn);
        assert_eq!(frames[0].1 + frames[1].1, SUB, "at turn {turn}");
        let (k, n) = (frames[0].0 - SWEEP, frames[1].1);
        assert!(k < FRAMES && frames[1].0 - SWEEP == (k + 1) % FRAMES);
        // Where the trail sits, in frames, against where the arm is.
        let shown = k as f32 + n as f32 / SUB as f32;
        let arm = turn * FRAMES as f32;
        let gap =
            (shown - arm + FRAMES as f32 / 2.0).rem_euclid(FRAMES as f32) - FRAMES as f32 / 2.0;
        assert!(
            gap.abs() <= 0.5 / SUB as f32 + 1e-3,
            "trail {shown} vs arm {arm}"
        );
    }
}
