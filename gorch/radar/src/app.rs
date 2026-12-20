//! Renderer state: the current snapshot, the selection and input handling.

use ratatui::{
    crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind},
    layout::Rect,
};

use crate::{
    model::{Event, Point, Snapshot},
    scope,
};

/// Time sources for one frame, set by the caller so rendering stays deterministic in tests.
#[derive(Default, Clone, Copy)]
pub struct Clock {
    pub anim_ms: u64,
    pub epoch_ms: i64,
}

#[derive(Default)]
pub struct App {
    pub snap: Snapshot,
    pub selected: Option<String>,
    pub help: bool,
    pub quit: bool,
    pub clock: Clock,
    /// Click regions of the frame currently on screen.
    pub hits: Vec<(Rect, usize)>,
    pub scope: scope::Cache,
    /// First visible row of the board fallback, kept between frames so the view moves only when it must.
    pub scroll: usize,
    /// PROTOTYPE: index into `prototype::VARIANTS`, the fake all-clear toggle and the restyled scope cache.
    pub variant: usize,
    pub fake_clear: bool,
    pub look: u8,
    pub kitty: crate::prototype_kitty::Kitty,
    pub scope2: crate::prototype::Cache2,
    events: Vec<Event>,
}

impl App {
    pub fn index(&self) -> Option<usize> {
        let key = self.selected.as_ref()?;
        self.snap.points.iter().position(|p| &p.key == key)
    }

    pub fn point(&self) -> Option<&Point> {
        self.snap.points.get(self.index()?)
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    /// Take a new snapshot. The selection stays on the same Task key and falls back to the first Task.
    pub fn apply(&mut self, mut snap: Snapshot) {
        snap.sanitize();
        let has = |key: &String| snap.points.iter().any(|p| &p.key == key);
        let seeded = snap.selected.take().filter(has);
        let kept = self.selected.clone().filter(has);
        let next = seeded
            .clone()
            .or(kept)
            .or_else(|| snap.points.first().map(|p| p.key.clone()));
        if seeded.is_none() && next.is_some() && next != self.selected {
            self.events
                .push(Event::Select(next.clone().unwrap_or_default()));
        }
        self.selected = next;
        self.snap = snap;
    }

    fn select_index(&mut self, i: usize) {
        let key = self.snap.points[i].key.clone();
        if self.selected.as_ref() != Some(&key) {
            self.selected = Some(key.clone());
            self.events.push(Event::Select(key));
        }
    }

    pub fn cycle(&mut self, dir: isize) {
        let n = self.snap.points.len() as isize;
        if n == 0 {
            return;
        }
        let at = self.index().unwrap_or(0) as isize;
        self.select_index((at + dir).rem_euclid(n) as usize);
    }

    /// PROTOTYPE: step through the strip order (attention first) instead of the scope order.
    fn strip_step(&mut self, dir: isize) {
        let (order, _, _) =
            crate::prototype::order(&self.snap.points, self.clock.epoch_ms, self.fake_clear);
        if order.is_empty() {
            return;
        }
        let n = order.len() as isize;
        let next = match self.index().and_then(|i| order.iter().position(|&o| o == i)) {
            Some(at) => order[(at as isize + dir).rem_euclid(n) as usize],
            None => order[0],
        };
        self.select_index(next);
    }

    pub fn key(&mut self, key: KeyEvent) {
        let variants = crate::prototype::VARIANTS.len();
        match key.code {
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => self.quit(),
            KeyCode::Char('q') => self.quit(),
            KeyCode::Char('[') => self.variant = (self.variant + variants - 1) % variants,
            KeyCode::Char(']') => self.variant = (self.variant + 1) % variants,
            KeyCode::Char('a') => self.fake_clear = !self.fake_clear,
            KeyCode::Char('s') => self.look = (self.look + 1) % crate::prototype::LOOKS.len() as u8,
            KeyCode::Down if self.variant > 0 => self.strip_step(1),
            KeyCode::Up if self.variant > 0 => self.strip_step(-1),
            KeyCode::Right | KeyCode::Down => self.cycle(1),
            KeyCode::Left | KeyCode::Up => self.cycle(-1),
            KeyCode::Enter => {
                if let Some(key) = self.selected.clone() {
                    self.events.push(Event::Focus(key));
                }
            }
            KeyCode::Char('?') => self.help = !self.help,
            _ => {}
        }
    }

    fn quit(&mut self) {
        self.quit = true;
        self.events.push(Event::Quit(true));
    }

    /// A left click selects the Task under it, the wheel cycles. Hit regions come from the frame on screen.
    /// Clicking the selected Task only selects; opening its workspace stays on Enter.
    pub fn mouse(&mut self, mouse: MouseEvent) {
        match mouse.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                let (x, y) = (mouse.column, mouse.row);
                let hit = self
                    .hits
                    .iter()
                    .find(|(r, _)| x >= r.x && x < r.right() && y >= r.y && y < r.bottom())
                    .map(|&(_, i)| i);
                if let Some(i) = hit {
                    self.select_index(i);
                }
            }
            MouseEventKind::ScrollDown => self.cycle(1),
            MouseEventKind::ScrollUp => self.cycle(-1),
            _ => {}
        }
    }
}
