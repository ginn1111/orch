//! gorch-radar: the Ratatui renderer of the gorch Task radar.
//!
//! The Node controller starts this binary with the terminal inherited, snapshots arriving as JSON
//! lines on fd 3 and events leaving as JSON lines on fd 4.

mod app;
mod model;
mod prototype;
mod prototype_kitty;
mod scope;
#[cfg(test)]
mod tests;
mod theme;
mod ui;

use std::{
    fs::File,
    io::{self, stdout, BufRead, BufReader, Write},
    os::fd::FromRawFd,
    process::ExitCode,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use ratatui::{
    crossterm::{
        event::{self, DisableMouseCapture, EnableMouseCapture, Event as Input, KeyEventKind},
        execute,
    },
    DefaultTerminal,
};

use app::{App, Clock};
use model::Snapshot;

// PROTOTYPE: 60 FPS so the kitty look's braille sweep arm moves every frame.
const FRAME: Duration = Duration::from_micros(16_667);
static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

fn restore() {
    prototype_kitty::clear(&mut stdout());
    let _ = execute!(stdout(), DisableMouseCapture);
    ratatui::restore();
    let _ = execute!(stdout(), ratatui::crossterm::cursor::Show);
}

/// `Some` for a snapshot, `None` once the controller closes fd 3.
fn spawn_reader(input: File) -> Receiver<Option<Snapshot>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(input).lines() {
            let Ok(line) = line else { break };
            if let Ok(snapshot) = serde_json::from_str(&line) {
                if tx.send(Some(snapshot)).is_err() {
                    return;
                }
            }
        }
        let _ = tx.send(None);
    });
    rx
}

fn run(
    terminal: &mut DefaultTerminal,
    rx: &Receiver<Option<Snapshot>>,
    mut out: File,
) -> io::Result<()> {
    let start = Instant::now();
    let mut app = App::default();
    app.variant = prototype::initial();
    app.look = prototype::initial_look();
    let mut next = Instant::now();
    loop {
        loop {
            match rx.try_recv() {
                Ok(Some(snapshot)) => app.apply(snapshot),
                Ok(None) | Err(TryRecvError::Disconnected) => return Ok(()),
                Err(TryRecvError::Empty) => break,
            }
        }
        // An orphan (controller killed without closing fd 3, e.g. a sibling still holds it) would
        // otherwise keep drawing forever; crossterm spins on a hung-up tty.
        // SAFETY: getppid has no preconditions.
        if STOP.load(Ordering::Relaxed) || unsafe { libc::getppid() } == 1 {
            return Ok(());
        }
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        app.clock = Clock {
            anim_ms: start.elapsed().as_millis() as u64,
            epoch_ms: epoch,
        };
        // PROTOTYPE: the kitty look asks for its scope images while drawing; send them after the text.
        app.kitty.req = None;
        terminal.draw(|f| ui::draw(f, &mut app))?;
        app.kitty.flush(&mut stdout().lock())?;

        next += FRAME;
        let now = Instant::now();
        if next < now {
            next = now + FRAME;
        }
        while let Some(left) = next.checked_duration_since(Instant::now()) {
            if app.quit || STOP.load(Ordering::Relaxed) || !event::poll(left)? {
                break;
            }
            match event::read()? {
                Input::Key(key) if key.kind == KeyEventKind::Press => app.key(key),
                Input::Mouse(mouse) => app.mouse(mouse),
                _ => {}
            }
        }
        for event in app.take_events() {
            let line = serde_json::to_string(&event).map_err(io::Error::other)?;
            // A write error means the controller is gone.
            if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
                return Ok(());
            }
        }
        if app.quit {
            return Ok(());
        }
    }
}

fn main() -> ExitCode {
    // SAFETY: fcntl on fixed descriptors with valid arguments.
    let wired =
        unsafe { libc::fcntl(3, libc::F_GETFD) != -1 && libc::fcntl(4, libc::F_GETFD) != -1 };
    if !wired {
        eprintln!("gorch-radar is started by gorch (snapshots on fd 3, events on fd 4); run: npm run radar");
        return ExitCode::from(2);
    }
    // SAFETY: the handler only stores to an atomic; SIGPIPE is ignored so a dead controller is a write error.
    unsafe {
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        for signal in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT] {
            libc::signal(signal, handler);
        }
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    // SAFETY: the controller passes these two descriptors to us and nothing else owns them.
    let (input, out) = unsafe { (File::from_raw_fd(3), File::from_raw_fd(4)) };
    let rx = spawn_reader(input);

    let mut terminal = ratatui::init();
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore();
        hook(info);
    }));
    let result = execute!(stdout(), EnableMouseCapture).and_then(|()| run(&mut terminal, &rx, out));
    restore();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("gorch-radar: {error}");
            ExitCode::FAILURE
        }
    }
}
