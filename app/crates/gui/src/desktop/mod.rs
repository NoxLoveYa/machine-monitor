//! The app around its window: the tray icon, the global key, the notices, and showing and hiding the window.
//!
//! The window is shown and hidden by the OS call first ([`platform::window`]) and then by Slint, so that Slint's state
//! follows. For the global key and the tray the OS call is made on the shell's thread, which has the right to take the
//! foreground.

mod prefs;
mod tray;

use std::{
    cell::{Cell, RefCell},
    io,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicIsize, Ordering},
    },
    time::Duration,
};

use platform::{
    autostart::Autostart,
    shell::{Event as ShellEvent, Notice, Shell, tray_icon_size},
    window::{self, Toggle},
};
use slint::{
    CloseRequestResponse, ComponentHandle, Timer, TimerMode,
    winit_030::winit::{
        self,
        dpi::PhysicalSize,
        platform::windows::{IconExtWindows, WindowExtWindows},
        raw_window_handle::{HasWindowHandle, RawWindowHandle},
    },
};

use crate::{
    App, Frame, MainWindow,
    app::Notices,
    draw::icon::tray_icons,
    prefs::Prefs,
    protocol::{self, Message},
    source::Event,
};

use prefs::{Shared, Store, Stored, Windows, lock};

/// The app's name, for the single instance and the shell.
pub const NAME: &str = "machine-monitor";

/// The `preferred-width` and `preferred-height` of `main.slint`: Slint does not use them for a window that is made
/// hidden.
const FIRST_SIZE: (f32, f32) = (1100.0, 720.0);

/// A window that does not draw is shown anyway after this long.
const UNCLOAK_AFTER: Duration = Duration::from_millis(300);

/// What the shell's thread shares with the window's.
#[derive(Clone)]
struct Os {
    /// The window's handle; 0 until there is one.
    handle: Arc<AtomicIsize>,
    /// The window was on the screen: only then is its place worth keeping.
    seen: Arc<AtomicBool>,
    cloaked: Arc<AtomicBool>,
    stored: Shared,
}

impl Os {
    fn window(&self) -> Option<isize> {
        Some(self.handle.load(Ordering::Acquire)).filter(|h| *h != 0)
    }

    /// Before a window that is out of sight is shown: it stays invisible until it has drawn, so that no empty or old
    /// picture flashes.
    fn cloak_hidden(&self, handle: isize) {
        if !window::is_visible(handle) {
            self.cloaked.store(true, Ordering::Release);
            window::cloak(handle, true);
        }
    }

    fn uncloak(&self) {
        if self.cloaked.swap(false, Ordering::AcqRel)
            && let Some(handle) = self.window()
        {
            window::cloak(handle, false);
        }
    }

    /// Shows the window with the focus.
    fn raise(&self) {
        if let Some(handle) = self.window() {
            self.cloak_hidden(handle);
            window::show(handle);
        }
    }

    fn remember_place(&self) {
        if self.seen.load(Ordering::Acquire)
            && let Some(bounds) = self.window().and_then(window::bounds)
        {
            lock(&self.stored).remember(bounds);
        }
    }
}

struct Desktop {
    window: slint::Weak<MainWindow>,
    app: Rc<App>,
    os: Os,
    shell: Rc<Shell>,
    prefs: Rc<Store>,
    status: RefCell<tray::Status>,
    /// The pixels of the tray icons now.
    icon_size: Cell<u32>,
    uncloak: Timer,
}

/// The app's notices go to the tray. A click comes back as [`ShellEvent::NoticeClicked`].
struct TrayNotices;

impl Notices for TrayNotices {
    fn show(&self, notice: &protocol::Notice) {
        with(|d| {
            d.shell.notify(Notice {
                id: notice.id.clone(),
                title: notice.title.clone(),
                text: notice.text.clone(),
            });
        });
    }
}

thread_local! {
    static DESKTOP: RefCell<Option<Rc<Desktop>>> = const { RefCell::new(None) };
}

fn with(f: impl FnOnce(&Desktop)) {
    let desktop = DESKTOP.with(|d| d.borrow().clone());
    if let Some(desktop) = desktop {
        f(&desktop);
    }
}

/// From the shell's thread to the window's.
fn on_ui(f: impl FnOnce(&Desktop) + Send + 'static) {
    if let Err(e) = slint::invoke_from_event_loop(move || with(f)) {
        log::debug!("the window is gone: {e}");
    }
}

pub(crate) fn quit() {
    if let Err(e) = slint::quit_event_loop() {
        log::error!("cannot quit: {e}");
    }
}

/// Puts the tray icon up, registers the key and makes closing the window hide it.
pub(crate) fn start(window: &MainWindow, app: &Rc<App>) -> io::Result<()> {
    let (stored, troubles) = Stored::load(platform::paths::settings_file());
    let os = Os {
        handle: Arc::default(),
        seen: Arc::default(),
        cloaked: Arc::default(),
        stored: Arc::new(Mutex::new(stored)),
    };
    let for_shell = os.clone();
    let status = tray::Status::default();
    let icon_size = tray_icon_size();
    let icons = tray_icons(icon_size);
    let shell = Shell::start(NAME, icons, status.model(false), move |event| {
        shell_event(&for_shell, event);
    })?;
    let shell = Rc::new(shell);
    let autostart = std::env::current_exe()
        .and_then(|exe| Autostart::new(&exe))
        .inspect_err(|e| log::warn!("cannot reach the autostart entry: {e}"))
        .ok();
    let system = Windows {
        shell: Rc::downgrade(&shell),
        autostart,
    };
    let changed = Box::new(|_: &_| with(Desktop::update_tray));
    let prefs = Rc::new(Store::new(
        Arc::clone(&os.stored),
        Box::new(system),
        troubles,
        changed,
    ));

    let desktop = Rc::new(Desktop {
        window: window.as_weak(),
        app: Rc::clone(app),
        os,
        shell,
        prefs,
        status: RefCell::new(status),
        icon_size: Cell::new(icon_size),
        uncloak: Timer::default(),
    });
    desktop.update_tray();
    let prefs = Rc::clone(&desktop.prefs);
    DESKTOP.with(|d| *d.borrow_mut() = Some(desktop));
    app.set_notices(Rc::new(TrayNotices));
    app.set_prefs(prefs);

    window.global::<Frame<'_>>().on_close(put_away);
    window.window().on_close_requested(|| {
        put_away();
        CloseRequestResponse::KeepWindowShown
    });
    Ok(())
}

/// Keeps the window's place, then takes the tray icon and the key away.
pub(crate) fn end() {
    if let Some(desktop) = DESKTOP.with(|d| d.borrow_mut().take()) {
        desktop.os.remember_place();
    }
}

/// The OS window exists, still hidden. `show`: not a start into the tray.
pub(crate) fn window_ready(os_window: &winit::window::Window, show: bool) {
    with(|d| d.window_ready(os_window, show));
}

/// The window goes into the tray: its close button, and Esc on the first screen.
pub(crate) fn put_away() {
    // Not from inside the callback or the event that asked for it.
    Timer::single_shot(Duration::ZERO, || {
        with(|d| {
            if let Some(handle) = d.os.window() {
                window::hide(handle);
            }
            d.hidden();
        });
    });
}

/// A line of the engine, for the tray and the notices.
pub(crate) fn hear(event: &Event) {
    with(|d| d.hear(event));
}

/// The window is about to draw: a cloaked one can be seen at the next turn of the loop.
pub(crate) fn drawing() {
    with(|d| {
        if d.os.cloaked.load(Ordering::Acquire) {
            Timer::single_shot(Duration::ZERO, || with(|d| d.os.uncloak()));
        }
    });
}

/// Runs on the shell's thread.
fn shell_event(os: &Os, event: ShellEvent) {
    match event {
        ShellEvent::Hotkey => {
            let Some(handle) = os.window() else {
                return;
            };
            os.cloak_hidden(handle);
            match window::toggle(handle) {
                Toggle::Show => on_ui(Desktop::shown),
                Toggle::Hide => on_ui(Desktop::hidden),
            }
        }
        ShellEvent::Open | ShellEvent::Menu(tray::OPEN) => {
            os.raise();
            on_ui(Desktop::shown);
        }
        ShellEvent::NoticeClicked(id) => {
            os.raise();
            on_ui(move |d| {
                // The notice about autostart has no id: the window is all there is to show.
                if !id.is_empty() {
                    d.app.notice_clicked(&id);
                }
                d.shown();
            });
        }
        ShellEvent::DisplayChanged => on_ui(Desktop::fit_icons),
        ShellEvent::Menu(tray::AUTOSTART) => on_ui(Desktop::toggle_autostart),
        ShellEvent::Menu(tray::QUIT) => on_ui(|_| quit()),
        ShellEvent::SessionEnding => {
            // Here: the process may be ended as soon as this returns.
            os.remember_place();
            on_ui(|_| quit());
        }
        ShellEvent::Menu(_) => {}
    }
}

/// The icon that `build.rs` puts into the exe, for the taskbar and Alt+Tab.
fn set_window_icon(os_window: &winit::window::Window) {
    let small = tray_icon_size();
    let icon = |pixels: u32| {
        winit::window::Icon::from_resource(1, Some(PhysicalSize::new(pixels, pixels)))
            .inspect_err(|e| log::debug!("the exe has no icon: {e}"))
            .ok()
    };
    os_window.set_window_icon(icon(small));
    os_window.set_taskbar_icon(icon(small * 2));
}

fn handle_of(os_window: &winit::window::Window) -> Option<isize> {
    match os_window.window_handle().ok()?.as_raw() {
        RawWindowHandle::Win32(window) => Some(window.hwnd.get()),
        _ => None,
    }
}

impl Desktop {
    fn window_ready(&self, os_window: &winit::window::Window, show: bool) {
        let (Some(handle), Some(main)) = (handle_of(os_window), self.window.upgrade()) else {
            log::error!("the window has no handle");
            return;
        };
        self.os.handle.store(handle, Ordering::Release);
        self.app
            .set_system_dark(os_window.theme() != Some(winit::window::Theme::Light));
        set_window_icon(os_window);
        let place = lock(&self.os.stored).window();
        match place {
            Some(bounds) => {
                window::place(handle, bounds);
                let inner = os_window.inner_size();
                let size = slint::PhysicalSize::new(inner.width, inner.height);
                main.window().set_size(size);
            }
            None => {
                let size = slint::LogicalSize::new(FIRST_SIZE.0, FIRST_SIZE.1);
                main.window().set_size(size);
            }
        }
        if show {
            self.os.raise();
            self.shown();
        }
    }

    /// The window was shown by the OS: Slint and the engine learn it.
    fn shown(&self) {
        if let Some(main) = self.window.upgrade()
            && let Err(e) = main.show()
        {
            log::error!("cannot show the window: {e}");
        }
        self.os.seen.store(true, Ordering::Release);
        self.app.set_window_visible(true);
        self.uncloak
            .start(TimerMode::SingleShot, UNCLOAK_AFTER, || {
                with(|d| d.os.uncloak());
            });
    }

    /// The window was hidden by the OS.
    fn hidden(&self) {
        self.os.remember_place();
        if let Some(main) = self.window.upgrade()
            && let Err(e) = main.hide()
        {
            log::error!("cannot hide the window: {e}");
        }
        self.app.set_window_visible(false);
        self.os.uncloak();
    }

    fn hear(&self, event: &Event) {
        let mut status = self.status.borrow_mut();
        match event {
            Event::Message(message) => match &**message {
                Message::View(view) => status.heard(&view.sentence, &view.counts),
                Message::Problem(problem) => status.problem(&problem.title),
                _ => return,
            },
            Event::Status { sentence, counts } => status.heard(sentence, counts),
            Event::Ended(_) => status.ended(),
            Event::Started | Event::Played => return,
        }
        drop(status);
        self.update_tray();
    }

    fn toggle_autostart(&self) {
        let mut settings = self.prefs.settings();
        settings.start_with_windows = !settings.start_with_windows;
        match self.prefs.set(&settings) {
            // The settings page may be open.
            Ok(()) => self.app.refresh(),
            // The window may be hidden, so it is a notice.
            Err(text) => self.shell.notify(Notice {
                id: String::new(),
                title: "Machine monitor".into(),
                text,
            }),
        }
    }

    /// The taskbar may show icons of another size now.
    fn fit_icons(&self) {
        let size = tray_icon_size();
        if self.icon_size.replace(size) != size {
            self.shell.set_icons(tray_icons(size));
        }
    }

    fn update_tray(&self) {
        let start_with_windows = self.prefs.settings().start_with_windows;
        self.shell
            .set_tray(self.status.borrow().model(start_with_windows));
    }
}
