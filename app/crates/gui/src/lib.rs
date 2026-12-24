//! The window of the app: it starts the engine, or plays a file, and shows what it says.

use std::{
    cell::RefCell,
    error::Error,
    path::PathBuf,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use platform::single_instance;
use slint::{
    ComponentHandle,
    winit_030::{
        EventResult, WinitWindowAccessor,
        winit::{event::WindowEvent, window::Theme},
    },
};

pub mod app;
mod desktop;
pub mod draw;
mod frame;
pub mod host;
pub mod prefs;
pub mod protocol;
pub mod source;

slint::include_modules!();

pub use app::{App, Wire};
pub use platform::autostart::TRAY_ARG;
use protocol::Request;
use source::{Event, Link, Revival};

/// Where the data comes from: one of the two.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Launch {
    pub engine: Option<source::Engine>,
    /// A file with lines of an engine.
    pub replay: Option<PathBuf>,
    /// Starts in the light theme.
    pub light: bool,
    /// Starts into the tray: no window until it is asked for.
    pub tray: bool,
}

thread_local! {
    /// The controller and the way to the engine, for the closures other threads send to the UI thread.
    static APP: RefCell<Option<(Rc<App>, Rc<Native>)>> = const { RefCell::new(None) };
}

/// Counts the starts of the engine: what an old one still says is not for the new one.
static ROUND: AtomicU64 = AtomicU64::new(0);

struct Native {
    launch: Launch,
    link: RefCell<Option<Link>>,
    revival: RefCell<Revival>,
}

impl Wire for Native {
    fn send(&self, request: &Request) {
        if let Some(link) = &*self.link.borrow() {
            link.send(request);
        }
    }

    fn restart(&self) {
        if self.revival.borrow().revived() {
            return;
        }
        self.revival.take();
        let round = ROUND.fetch_add(1, Ordering::Relaxed) + 1;
        // The old one ends first.
        self.link.borrow_mut().take();
        let on_event = move |event| {
            let sent = slint::invoke_from_event_loop(move || {
                let running = APP.with(|app| app.borrow().clone());
                let current = ROUND.load(Ordering::Relaxed) == round;
                let Some((app, wire)) = running.filter(|_| current) else {
                    return;
                };
                wire.revival.borrow_mut().heard(&event);
                desktop::hear(&event);
                match event {
                    Event::Message(message) => app.message(*message),
                    Event::Ended(words) => app.engine_ended(&words),
                    Event::Started => {
                        if let Some(link) = &*wire.link.borrow() {
                            link.resend();
                        }
                    }
                    Event::Status { .. } | Event::Played => {}
                }
            });
            if let Err(e) = sent {
                log::debug!("the window is gone: {e}");
            }
        };
        let started = match (&self.launch.replay, &self.launch.engine) {
            (Some(file), _) => source::replay(file, on_event)
                .map_err(|e| format!("{} cannot be read: {e}", file.display())),
            (None, Some(engine)) => source::start(engine, engine_log(), on_event)
                .map_err(|e| format!("{} cannot be started: {e}", engine.program.display())),
            (None, None) => Err("nobody said where the engine is".into()),
        };
        match started {
            Ok(link) => *self.link.borrow_mut() = Some(link),
            // Told like an engine that ended, but not from inside the call that wanted it.
            Err(words) => {
                slint::Timer::single_shot(Duration::ZERO, move || {
                    if let Some((app, _)) = APP.with(|app| app.borrow().clone()) {
                        app.engine_ended(&words);
                    }
                });
            }
        }
    }
}

/// Where the engine's stderr goes.
fn engine_log() -> PathBuf {
    platform::paths::engine_log()
        .unwrap_or_else(|| std::env::temp_dir().join("machine-monitor-engine.log"))
}

/// Runs until Quit in the tray's menu or the end of the Windows session. Closing the window only hides it. When the app
/// runs already, asks that one to show its window and returns at once.
pub fn run(launch: Launch) -> Result<(), Box<dyn Error>> {
    let Some(_instance) = single_instance::acquire(desktop::NAME, !launch.tray)? else {
        log::info!("the app runs already");
        return Ok(());
    };
    let custom_frame = frame::install_backend();
    let window = MainWindow::new()?;
    if custom_frame {
        frame::connect(&window);
    }
    window.global::<Tokens<'_>>().set_dark(!launch.light);
    let (light, tray) = (launch.light, launch.tray);
    let wire = Rc::new(Native {
        launch,
        link: RefCell::default(),
        revival: RefCell::default(),
    });
    let host = host::Native {
        put_away: desktop::put_away,
    };
    let app = App::new(&window, wire.clone(), Rc::new(host));
    hook_window(&window, &app);
    desktop::start(&window, &app, light)?;
    APP.with(|slot| *slot.borrow_mut() = Some((app.clone(), wire.clone())));
    wire.restart();
    if tray {
        app.set_window_visible(false);
    }
    let weak = window.as_weak();
    // The OS window is made once the loop runs, shown or not.
    slint::spawn_local(async move {
        let Some(main) = weak.upgrade() else {
            return;
        };
        match main.window().winit_window().await {
            Ok(os_window) => desktop::window_ready(&os_window, !tray),
            Err(e) => {
                log::error!("there is no window: {e}");
                let _ = slint::quit_event_loop();
            }
        }
    })?;
    let ran = slint::run_event_loop_until_quit();
    desktop::end();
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
            WindowEvent::ThemeChanged(theme) => desktop::system_theme(*theme == Theme::Dark),
            WindowEvent::RedrawRequested => {
                desktop::drawing();
                // Slint draws after this hook, so the picture is there at the next turn of the loop.
                if !drawn.replace(true) {
                    slint::Timer::single_shot(Duration::ZERO, || {
                        log::info!("the first picture is up");
                    });
                }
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
                        // A window in the tray can be sized too.
                        let shown = window.is_visible() && !window.is_minimized();
                        app.set_window_visible(there && shown);
                    }
                });
            }
            _ => {}
        }
        EventResult::Propagate
    });
}
