//! The window of the app: it starts the engine, or plays a file, and shows what it says.

use std::{
    cell::RefCell,
    error::Error,
    path::PathBuf,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use slint::{
    ComponentHandle,
    winit_030::{EventResult, WinitWindowAccessor, winit::event::WindowEvent},
};

pub mod app;
pub mod draw;
mod frame;
pub mod host;
pub mod prefs;
pub mod protocol;
pub mod source;

slint::include_modules!();

pub use app::{App, Wire};
use protocol::Request;
use source::{Event, Link};

/// Where the data comes from: one of the two.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Launch {
    pub engine: Option<source::Engine>,
    /// A file with lines of an engine.
    pub replay: Option<PathBuf>,
    /// Starts in the light theme.
    pub light: bool,
}

thread_local! {
    /// The controller, for the closures other threads send to the UI thread.
    static APP: RefCell<Option<Rc<App>>> = const { RefCell::new(None) };
}

/// Counts the starts of the engine: what an old one still says is not for the new one.
static ROUND: AtomicU64 = AtomicU64::new(0);

struct Native {
    launch: Launch,
    link: RefCell<Option<Link>>,
}

impl Wire for Native {
    fn send(&self, request: &Request) {
        if let Some(link) = &*self.link.borrow() {
            link.send(request);
        }
    }

    fn restart(&self) {
        let round = ROUND.fetch_add(1, Ordering::Relaxed) + 1;
        // The old one ends first.
        self.link.borrow_mut().take();
        let on_event = move |event| {
            let sent = slint::invoke_from_event_loop(move || {
                let app = APP.with(|app| app.borrow().clone());
                let current = ROUND.load(Ordering::Relaxed) == round;
                match (app.filter(|_| current), event) {
                    (Some(app), Event::Message(message)) => app.message(*message),
                    (Some(app), Event::Ended(words)) => app.engine_ended(&words),
                    _ => {}
                }
            });
            if let Err(e) = sent {
                log::debug!("the window is gone: {e}");
            }
        };
        let started = match (&self.launch.replay, &self.launch.engine) {
            (Some(file), _) => source::replay(file, on_event)
                .map_err(|e| format!("{} cannot be read: {e}", file.display())),
            (None, Some(engine)) => source::start(engine, on_event)
                .map_err(|e| format!("{} cannot be started: {e}", engine.program.display())),
            (None, None) => Err("nobody said where the engine is".into()),
        };
        match started {
            Ok(link) => *self.link.borrow_mut() = Some(link),
            // Told like an engine that ended, but not from inside the call that wanted it.
            Err(words) => {
                slint::Timer::single_shot(Duration::ZERO, move || {
                    if let Some(app) = APP.with(|app| app.borrow().clone()) {
                        app.engine_ended(&words);
                    }
                });
            }
        }
    }
}

/// Runs until the window closes.
pub fn run(launch: Launch) -> Result<(), Box<dyn Error>> {
    let custom_frame = frame::install_backend();
    let window = MainWindow::new()?;
    if custom_frame {
        frame::connect(&window);
    }
    window.global::<Tokens<'_>>().set_dark(!launch.light);
    let wire = Rc::new(Native {
        launch,
        link: RefCell::default(),
    });
    let host = host::Native {
        window: window.as_weak(),
    };
    let app = App::new(&window, wire.clone(), Rc::new(host));
    hook_window(&window, &app);
    APP.with(|slot| *slot.borrow_mut() = Some(app));
    wire.restart();
    let ran = window.run();
    APP.with(|slot| slot.borrow_mut().take());
    // Ends the engine.
    wire.link.borrow_mut().take();
    ran?;
    Ok(())
}

/// What Slint does not tell about the window.
fn hook_window(window: &MainWindow, app: &Rc<App>) {
    let weak = Rc::downgrade(app);
    let main = window.as_weak();
    let drawn = std::cell::Cell::new(false);
    window.window().on_winit_window_event(move |_, event| {
        let Some(app) = weak.upgrade() else {
            return EventResult::Propagate;
        };
        if app.window_event(event) {
            return EventResult::PreventDefault;
        }
        match event {
            // An open menu takes the wheel from the page: the page scrolls, and the menu does not stay behind.
            WindowEvent::MouseWheel { .. } => app.close_card_menu(),
            WindowEvent::Focused(true) => app.refresh_reduced_motion(),
            // Slint draws after this hook, so the picture is there at the next turn of the loop.
            WindowEvent::RedrawRequested if !drawn.replace(true) => {
                slint::Timer::single_shot(Duration::ZERO, || log::info!("the first picture is up"));
            }
            WindowEvent::ScaleFactorChanged { .. } => {
                let weak = weak.clone();
                slint::Timer::single_shot(Duration::ZERO, move || {
                    if let Some(app) = weak.upgrade() {
                        app.refresh();
                    }
                });
            }
            // Windows does not shrink a minimised window to zero: it moves it away and sizes it to its icon. Slint
            // learns that from this same event, after this hook, so the check waits for the next turn of the loop.
            WindowEvent::Resized(_) => {
                let (weak, main) = (weak.clone(), main.clone());
                slint::Timer::single_shot(Duration::ZERO, move || {
                    if let (Some(app), Some(main)) = (weak.upgrade(), main.upgrade()) {
                        let window = main.window();
                        let size = window.size();
                        let there = size.width > 0 && size.height > 0;
                        app.set_window_visible(there && !window.is_minimized());
                    }
                });
            }
            _ => {}
        }
        EventResult::Propagate
    });
}
