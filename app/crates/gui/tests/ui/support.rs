//! What the tests of the window share: a Slint platform with the software renderer and no OS window, so nothing is shown
//! or clicked on the desktop, a clock of its own for every test, input, and pictures. Each test runs on a thread of its
//! own and so has its own platform.

pub mod samples;
pub mod settings;
pub mod spoken;

use std::{
    cell::{Cell, RefCell},
    io,
    path::{Path, PathBuf},
    rc::Rc,
    time::Duration,
};

use spoken::{AccessibleRole, Spoken, spoken};

use gui::{
    App, AppUi, CardMenu, Frame, MainWindow, MenuRow, NowUi, Screen, Shell, Tokens, Wire,
    host::Host,
    protocol::{Message, Request, View},
};
use slint::{
    ComponentHandle, LogicalPosition, Model as _, PhysicalSize, Rgb8Pixel, SharedPixelBuffer,
    SharedString,
    platform::{
        Clipboard, Key, Platform, PlatformError, PointerEventButton, WindowAdapter, WindowEvent,
        software_renderer::{MinimalSoftwareWindow, PremultipliedRgbaColor, RepaintBufferType},
    },
};

pub const WIDTH: u32 = 1100;
pub const HEIGHT: u32 = 720;

thread_local! {
    static ADAPTER: RefCell<Option<Rc<MinimalSoftwareWindow>>> = const { RefCell::new(None) };
    static CLOCK_MS: Cell<u64> = const { Cell::new(0) };
    static CLIPBOARD: RefCell<String> = const { RefCell::new(String::new()) };
}

struct OffScreen;

impl Platform for OffScreen {
    fn create_window_adapter(&self) -> Result<Rc<dyn WindowAdapter>, PlatformError> {
        let adapter = MinimalSoftwareWindow::new(RepaintBufferType::NewBuffer);
        ADAPTER.with(|a| *a.borrow_mut() = Some(adapter.clone()));
        Ok(adapter)
    }

    fn duration_since_start(&self) -> Duration {
        Duration::from_millis(CLOCK_MS.get())
    }

    fn set_clipboard_text(&self, text: &str, _: Clipboard) {
        CLIPBOARD.with(|c| text.clone_into(&mut c.borrow_mut()));
    }
}

/// What was copied last.
pub fn clipboard() -> String {
    CLIPBOARD.with(|c| c.borrow().clone())
}

fn adapter() -> Rc<MinimalSoftwareWindow> {
    ADAPTER.with(|a| a.borrow().clone().expect("a window was created"))
}

// ---- The world around the window ----

#[derive(Default)]
pub struct Computer {
    pub reduced_motion: Cell<bool>,
    pub opened: RefCell<Vec<PathBuf>>,
    pub put_away: Cell<usize>,
    pub quit: Cell<bool>,
}

impl Host for Computer {
    fn open_folder(&self, dir: &Path) -> io::Result<()> {
        self.opened.borrow_mut().push(dir.to_path_buf());
        Ok(())
    }
    fn has_folder(&self, dir: &Path) -> bool {
        dir == Path::new(samples::LOGS)
    }
    fn put_away(&self) {
        self.put_away.set(self.put_away.get() + 1);
    }
    fn quit(&self) {
        self.quit.set(true);
    }
    fn reduced_motion(&self) -> bool {
        self.reduced_motion.get()
    }
    fn monotonic_ms(&self) -> u64 {
        CLOCK_MS.get()
    }
}

#[derive(Default)]
pub struct Engine {
    pub told: RefCell<Vec<Request>>,
    pub starts: Cell<usize>,
}

impl Wire for Engine {
    fn send(&self, request: &Request) {
        self.told.borrow_mut().push(request.clone());
    }
    fn restart(&self) {
        self.starts.set(self.starts.get() + 1);
    }
}

pub struct Ctx {
    pub window: MainWindow,
    pub app: Rc<App>,
    pub engine: Rc<Engine>,
    pub host: Rc<Computer>,
}

impl Ctx {
    /// A window that heard nothing yet.
    pub fn silent() -> Self {
        slint::platform::set_platform(Box::new(OffScreen)).expect("first platform of the thread");
        let window = MainWindow::new().unwrap();
        window.global::<Frame<'_>>().set_custom(true);
        let (engine, host) = (Rc::<Engine>::default(), Rc::<Computer>::default());
        let app = App::new(&window, engine.clone(), host.clone());
        window.show().unwrap();
        resize(WIDTH, HEIGHT);
        settle();
        Self {
            window,
            app,
            engine,
            host,
        }
    }

    pub fn with(view: View) -> Self {
        let c = Self::silent();
        c.show(view);
        c
    }

    pub fn show(&self, view: View) {
        self.app.message(Message::View(Box::new(view)));
        settle();
    }

    /// Answers what the app opened with the sample of that job, if there is one.
    pub fn answer(&self) {
        let told = std::mem::take(&mut *self.engine.told.borrow_mut());
        let opened = told.iter().rev().find_map(|r| match r {
            Request::Open { id } => Some(id.clone()),
            _ => None,
        });
        if let Some(id) = opened {
            self.app
                .message(Message::Job(Box::new(samples::detail(&id))));
        }
        settle();
    }

    /// The control whose name begins like that.
    pub fn named(&self, role: AccessibleRole, name: &str) -> Spoken {
        render();
        let all = spoken(&self.window);
        let found = all
            .iter()
            .find(|s| s.role == role && s.name.starts_with(name));
        found
            .unwrap_or_else(|| {
                panic!(
                    "no {role:?} {name}: {:#?}",
                    all.iter().map(|s| &s.name).collect::<Vec<_>>()
                )
            })
            .clone()
    }

    pub fn click_on(&self, role: AccessibleRole, name: &str) {
        click(self, self.named(role, name).middle());
    }

    /// What the app told the engine since the last time.
    pub fn told(&self) -> Vec<Request> {
        std::mem::take(&mut *self.engine.told.borrow_mut())
    }

    pub fn screen(&self) -> Screen {
        self.window.global::<AppUi<'_>>().get_screen()
    }

    pub fn title(&self) -> String {
        self.window.global::<NowUi<'_>>().get_title().into()
    }

    pub fn dark(&self, on: bool) {
        self.window.global::<Tokens<'_>>().set_dark(on);
        settle();
    }

    pub fn toast(&self) -> String {
        let shell = self.window.global::<Shell<'_>>();
        match shell.get_toast_open() {
            true => shell.get_toast_text().into(),
            false => String::new(),
        }
    }
}

/// The size in logical pixels at 100 %.
pub fn resize(width: u32, height: u32) {
    adapter().set_size(PhysicalSize::new(width, height));
}

/// Moves the clock; what was due runs at the next [`settle`].
pub fn advance(ms: u64) {
    CLOCK_MS.set(CLOCK_MS.get() + ms);
}

/// Runs timers and animations to their end: 800 ms in steps of 50. Draws first, as the real window does: layout and
/// what hangs on it (sizes, the first focus) run on a draw.
pub fn settle() {
    render();
    for _ in 0..16 {
        advance(50);
        slint::platform::update_timers_and_animations();
    }
}

// ---- Pictures ----

pub fn render() -> SharedPixelBuffer<Rgb8Pixel> {
    let adapter = adapter();
    adapter.window().request_redraw();
    let size = adapter.size();
    let mut buffer = SharedPixelBuffer::<Rgb8Pixel>::new(size.width, size.height);
    let drew = adapter.draw_if_needed(|renderer| {
        renderer.render(buffer.make_mut_slice(), size.width as usize);
    });
    assert!(drew, "nothing was drawn");
    buffer
}

/// Draws only what changed, as the real window does. False when nothing did.
pub fn redraw_into(pixels: &mut [PremultipliedRgbaColor]) -> bool {
    let width = adapter().size().width as usize;
    adapter().draw_if_needed(|renderer| {
        renderer.set_repaint_buffer_type(RepaintBufferType::ReusedBuffer);
        renderer.render(pixels, width);
    })
}

/// Writes the window to `<name>.png` in the folder `MM_SHOTS` names.
pub fn shot(name: &str) {
    let Some(dir) = std::env::var_os("MM_SHOTS") else {
        return;
    };
    // The first draw lays the window out; the pictures of the right size come after it.
    settle();
    settle();
    let buffer = render();
    std::fs::create_dir_all(&dir).unwrap();
    let file = std::fs::File::create(Path::new(&dir).join(format!("{name}.png"))).unwrap();
    let mut encoder = png::Encoder::new(io::BufWriter::new(file), buffer.width(), buffer.height());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(buffer.as_bytes()).unwrap();
}

// ---- Input, in logical pixels ----

pub fn click(c: &Ctx, at: (f32, f32)) {
    drag(c, at, at);
    settle();
}

pub fn wheel(c: &Ctx, (x, y): (f32, f32), by: f32) {
    c.window
        .window()
        .dispatch_event(WindowEvent::PointerScrolled {
            position: LogicalPosition::new(x, y),
            delta_x: 0.0,
            delta_y: by,
        });
    settle();
}

pub fn drag(c: &Ctx, from: (f32, f32), to: (f32, f32)) {
    let at = |(x, y): (f32, f32)| LogicalPosition::new(x, y);
    let button = PointerEventButton::Left;
    let w = c.window.window();
    w.dispatch_event(WindowEvent::PointerMoved { position: at(from) });
    w.dispatch_event(WindowEvent::PointerPressed {
        position: at(from),
        button,
    });
    if from != to {
        w.dispatch_event(WindowEvent::PointerMoved { position: at(to) });
    }
    w.dispatch_event(WindowEvent::PointerReleased {
        position: at(to),
        button,
    });
}

pub fn right_click(c: &Ctx, (x, y): (f32, f32)) {
    let position = LogicalPosition::new(x, y);
    let button = PointerEventButton::Right;
    let w = c.window.window();
    w.dispatch_event(WindowEvent::PointerMoved { position });
    w.dispatch_event(WindowEvent::PointerPressed { position, button });
    settle();
    w.dispatch_event(WindowEvent::PointerReleased { position, button });
    settle();
}

pub fn press_text(c: &Ctx, text: &str) {
    let w = c.window.window();
    w.dispatch_event(WindowEvent::KeyPressed { text: text.into() });
    w.dispatch_event(WindowEvent::KeyReleased { text: text.into() });
    settle();
}

pub fn press(c: &Ctx, keys: &[Key]) {
    for key in keys {
        press_text(c, &SharedString::from(*key));
    }
}

pub fn ctrl(c: &Ctx, text: &str) {
    holding(c, Key::Control, text);
}

/// Types `text` while `key` is down.
pub fn holding(c: &Ctx, key: Key, text: &str) {
    let key = SharedString::from(key);
    let w = c.window.window();
    w.dispatch_event(WindowEvent::KeyPressed { text: key.clone() });
    press_text(c, text);
    w.dispatch_event(WindowEvent::KeyReleased { text: key });
}

// ---- The menu of a card ----

pub fn menu_rows(c: &Ctx) -> Vec<MenuRow> {
    let menu = c.window.global::<CardMenu<'_>>();
    assert!(menu.get_showing(), "no menu is open");
    menu.get_rows().iter().collect()
}

/// Goes to a row of the open menu with the arrow keys and takes it.
pub fn choose(c: &Ctx, text: &str) {
    let rows = menu_rows(c);
    let at = rows.iter().position(|row| row.text == text);
    let at = at.unwrap_or_else(|| panic!("no row {text}: {rows:?}"));
    assert!(!rows[at].disabled, "{text}: {}", rows[at].tip);
    let before = rows[..at].iter().filter(|r| !r.disabled && !r.heading);
    for _ in before {
        press(c, &[Key::DownArrow]);
    }
    press(c, &[Key::Return]);
    assert!(
        !c.window.global::<CardMenu<'_>>().get_showing(),
        "it closes"
    );
}
