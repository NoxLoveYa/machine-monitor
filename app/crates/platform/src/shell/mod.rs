//! The crate's own message thread. It holds the tray icon, the notices and the global key, hears a second start
//! of the app and the end of the Windows session. It blocks in `GetMessageW` (no polling).
//!
//! The toolkit's event loop stays on the main thread. Everything is reported as an [`Event`] on this thread; the
//! callback hands UI work over to the main thread and must not wait for it.

mod hotkeys;
mod notice;
mod tray;

use std::{
    cell::{Cell, RefCell},
    io, mem,
    panic::{AssertUnwindSafe, catch_unwind},
    ptr,
    rc::Rc,
    sync::{Arc, Mutex, MutexGuard, OnceLock, mpsc},
    thread::{self, JoinHandle},
};

use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        HiDpi::{GetDpiForSystem, GetDpiForWindow, GetSystemMetricsForDpi},
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, FindWindowW,
            GetMessageW, MSG, PostMessageW, PostQuitMessage, RegisterClassExW,
            RegisterWindowMessageW, SM_CXSMICON, SendMessageW, TranslateMessage, WM_APP, WM_CLOSE,
            WM_DISPLAYCHANGE, WM_DPICHANGED, WM_ENDSESSION, WM_HOTKEY, WM_QUERYENDSESSION,
            WM_SETTINGCHANGE, WNDCLASSEXW, WS_OVERLAPPED,
        },
    },
};

pub use notice::Notice;
pub use tray::{IconState, Icons, MenuEntry, Rgba, TrayModel};

use crate::{
    hotkey::{Hotkey, HotkeyError},
    wide,
};

const WM_REFRESH: u32 = WM_APP + 1;
/// What the shell sends the control window about the notice icon.
const WM_NOTICE: u32 = WM_APP + 2;
const WM_HOTKEY_REQUEST: u32 = WM_APP + 3;
/// A second start of the app asks this one to show its window.
pub(crate) const WM_SHOW: u32 = WM_APP + 4;
const WM_STOP: u32 = WM_APP + 5;

/// What happened; delivered on the shell's thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    /// A left click or double click on the tray icon, or a second start of the app.
    Open,
    /// A menu entry was chosen (its id). A check entry keeps its mark until a new model changes it.
    Menu(&'static str),
    /// The global key was pressed. Call [`crate::window::toggle`] from here: this message gives the process
    /// the right to take the foreground.
    Hotkey,
    /// The user clicked the notice with this id.
    NoticeClicked(String),
    /// Windows is signing out or shutting down: save now, the process may be ended right after.
    SessionEnding,
    /// The screens, their scaling or the taskbar may have changed: [`tray_icon_size`] may give another size.
    DisplayChanged,
}

/// The pixels of a tray icon: the small icon at the scaling of the monitor with the taskbar.
pub fn tray_icon_size() -> u32 {
    let taskbar = wide("Shell_TrayWnd");
    // SAFETY: a NUL-terminated class name; the other calls take any value and fail with 0.
    let size = unsafe {
        let dpi = match GetDpiForWindow(FindWindowW(taskbar.as_ptr(), ptr::null())) {
            0 => GetDpiForSystem(),
            dpi => dpi,
        };
        GetSystemMetricsForDpi(SM_CXSMICON, dpi)
    };
    u32::try_from(size).ok().filter(|s| *s > 0).unwrap_or(16)
}

/// What Explorer sends every top-level window when it made its taskbar again, also after a change of scaling.
fn taskbar_created() -> u32 {
    static MESSAGE: OnceLock<u32> = OnceLock::new();
    let name = wide("TaskbarCreated");
    // SAFETY: a NUL-terminated string that outlives the call.
    *MESSAGE.get_or_init(|| unsafe { RegisterWindowMessageW(name.as_ptr()) })
}

#[derive(Default)]
struct Shared {
    model: Mutex<Option<TrayModel>>,
    icons: Mutex<Option<Icons>>,
    notices: Mutex<Vec<Notice>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The window class of the control window of the app called `name`.
pub(crate) fn class_name(name: &str) -> String {
    format!("{name}-shell")
}

/// The running shell. Dropping it removes the tray icon, frees the key and ends the thread.
pub struct Shell {
    window: isize,
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Shell {
    /// Shows the tray icon and starts the message thread. `name` is the app's name, the same as given to
    /// [`crate::single_instance::acquire`]. Start it after the UI toolkit's backend exists (or with a DPI aware
    /// manifest), so that the menu is sharp.
    pub fn start(
        name: &str,
        icons: Icons,
        model: TrayModel,
        on_event: impl Fn(Event) + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn(name, Some(icons), model, Box::new(on_event))
    }

    /// `icons: None` makes no tray icon, for tests.
    fn spawn(
        name: &str,
        icons: Option<Icons>,
        model: TrayModel,
        on_event: Box<dyn Fn(Event) + Send>,
    ) -> io::Result<Self> {
        let shared = Arc::new(Shared::default());
        let (ready, started) = mpsc::channel();
        let class = class_name(name);
        let for_thread = Arc::clone(&shared);
        let thread = thread::Builder::new()
            .name("shell".into())
            .spawn(move || run(&class, icons, model, on_event, for_thread, ready))?;
        let window = started
            .recv()
            .map_err(|_| io::Error::other("the shell thread ended while starting"))??;
        Ok(Self {
            window,
            shared,
            thread: Some(thread),
        })
    }

    /// Changes icon, tooltip and menu. A model equal to the one on screen does nothing.
    pub fn set_tray(&self, model: TrayModel) {
        *lock(&self.shared.model) = Some(model);
        self.post(WM_REFRESH);
    }

    /// Takes other icons, for another size.
    pub fn set_icons(&self, icons: Icons) {
        *lock(&self.shared.icons) = Some(icons);
        self.post(WM_REFRESH);
    }

    /// Shows a notice balloon (Windows shows it as a toast). A newer one replaces it.
    pub fn notify(&self, notice: Notice) {
        lock(&self.shared.notices).push(notice);
        self.post(WM_REFRESH);
    }

    /// Makes `hotkey` the global key (`None`: no key). The new one is registered first: on an error the old one
    /// stays (and stays suspended if it was).
    /// Success ends a [suspension](Self::suspend_hotkey).
    pub fn set_hotkey(&self, hotkey: Option<Hotkey>) -> Result<(), HotkeyError> {
        self.hotkey_request(hotkeys::Request::Set(hotkey))
    }

    /// Frees the key while the settings page records a new one.
    pub fn suspend_hotkey(&self) {
        // Freeing a key can not fail; a shell that is gone holds none.
        let _ = self.hotkey_request(hotkeys::Request::Suspend);
    }

    /// Takes the key back. Fails when another program registered it meanwhile.
    pub fn resume_hotkey(&self) -> Result<(), HotkeyError> {
        self.hotkey_request(hotkeys::Request::Resume)
    }

    fn hotkey_request(&self, request: hotkeys::Request) -> Result<(), HotkeyError> {
        let (op, key) = request.encode();
        // SAFETY: the message carries plain numbers. It runs on the shell thread and returns its answer; a
        // destroyed window gives 0.
        let answer = unsafe { SendMessageW(self.window as HWND, WM_HOTKEY_REQUEST, op, key) };
        hotkeys::decode_answer(answer)
    }

    fn post(&self, message: u32) {
        // SAFETY: PostMessageW takes any handle value; a destroyed window makes it fail.
        if unsafe { PostMessageW(self.window as HWND, message, 0, 0) } == 0 {
            log::warn!("the shell thread is gone: {}", io::Error::last_os_error());
        }
    }
}

impl Drop for Shell {
    fn drop(&mut self) {
        self.post(WM_STOP);
        if let Some(thread) = self.thread.take()
            // Dropped from the callback: the loop ends once it returns, and joining would wait for itself.
            && thread.thread().id() != thread::current().id()
            && thread.join().is_err()
        {
            log::warn!("the shell thread panicked");
        }
    }
}

type OnEvent = Rc<dyn Fn(Event)>;

// The window procedure and the menu handlers are bare functions, so the state lives where they can find it, on
// the shell thread. One cell per concern: Windows may call back into the thread while one of them is borrowed.
thread_local! {
    static ON_EVENT: RefCell<Option<OnEvent>> = const { RefCell::new(None) };
    static SHARED: RefCell<Option<Arc<Shared>>> = const { RefCell::new(None) };
    static HOTKEYS: RefCell<Option<hotkeys::Hotkeys>> = const { RefCell::new(None) };
    static NOTICE_FOR: Cell<Option<String>> = const { Cell::new(None) };
}

fn emit(event: Event) {
    let on_event = ON_EVENT.with(|f| f.borrow().clone());
    // A panic must not cross the Win32 frames that called us.
    if let Some(on_event) = on_event
        && catch_unwind(AssertUnwindSafe(|| on_event(event))).is_err()
    {
        log::error!("the event handler panicked");
    }
}

fn run(
    class: &str,
    icons: Option<Icons>,
    model: TrayModel,
    on_event: Box<dyn Fn(Event) + Send>,
    shared: Arc<Shared>,
    ready: mpsc::Sender<io::Result<isize>>,
) {
    let window = match control_window(class) {
        Ok(window) => window,
        Err(e) => {
            // The starter waits for this; it can not be gone.
            let _ = ready.send(Err(e));
            return;
        }
    };
    ON_EVENT.with(|f| *f.borrow_mut() = Some(Rc::from(on_event as Box<dyn Fn(Event)>)));
    SHARED.with(|s| *s.borrow_mut() = Some(Arc::clone(&shared)));
    HOTKEYS.with(|h| *h.borrow_mut() = Some(hotkeys::Hotkeys::new(window)));
    let tray = match icons {
        Some(icons) => tray::create(icons, model),
        None => Ok(()),
    };
    let ok = tray.is_ok();
    let _ = ready.send(tray.map(|()| window as isize));
    if ok {
        pump();
    }
    notice::remove(window);
    tray::destroy();
    HOTKEYS.with(|h| h.borrow_mut().take());
    ON_EVENT.with(|f| f.borrow_mut().take());
    // SAFETY: created above on this thread.
    unsafe { DestroyWindow(window) };
}

fn pump() {
    // SAFETY: MSG is plain data.
    let mut msg: MSG = unsafe { mem::zeroed() };
    loop {
        // SAFETY: `msg` is a valid out pointer.
        match unsafe { GetMessageW(&mut msg, ptr::null_mut(), 0, 0) } {
            0 => return,
            -1 => {
                log::error!("the message loop failed: {}", io::Error::last_os_error());
                return;
            }
            // SAFETY: `msg` was filled by GetMessageW.
            _ => unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            },
        }
    }
}

/// A hidden top-level window, never shown: a message-only window gets no `WM_ENDSESSION` and can not be found
/// by a second start.
fn control_window(class: &str) -> io::Result<HWND> {
    let class = wide(class);
    // SAFETY: a null module name gives this exe's handle.
    let instance = unsafe { GetModuleHandleW(ptr::null()) };
    let wc = WNDCLASSEXW {
        cbSize: mem::size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(window_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: instance,
        hIcon: ptr::null_mut(),
        hCursor: ptr::null_mut(),
        hbrBackground: ptr::null_mut(),
        lpszMenuName: ptr::null(),
        lpszClassName: class.as_ptr(),
        hIconSm: ptr::null_mut(),
    };
    // SAFETY: `wc` is fully initialised and `class` outlives the call; a second registration fails harmlessly.
    unsafe { RegisterClassExW(&wc) };
    // SAFETY: the class is registered; all other arguments are null or plain values.
    let window = unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            class.as_ptr(),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            instance,
            ptr::null(),
        )
    };
    if window.is_null() {
        Err(io::Error::last_os_error())
    } else {
        Ok(window)
    }
}

unsafe extern "system" fn window_proc(
    window: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_REFRESH => {
            if let Some(shared) = SHARED.with(|s| s.borrow().clone()) {
                if let Some(icons) = lock(&shared.icons).take() {
                    tray::set_icons(icons);
                }
                if let Some(model) = lock(&shared.model).take() {
                    tray::apply(model);
                }
                let notices = mem::take(&mut *lock(&shared.notices));
                if let Some(last) = notices.last() {
                    notice::show(window, last);
                }
            }
            0
        }
        WM_NOTICE => {
            notice::on_callback(window, (lparam as u32) & 0xFFFF);
            0
        }
        WM_HOTKEY_REQUEST => HOTKEYS.with(|h| {
            h.borrow_mut()
                .as_mut()
                .map_or(0, |hotkeys| hotkeys.handle(wparam, lparam))
        }),
        WM_HOTKEY => {
            emit(Event::Hotkey);
            0
        }
        WM_SHOW => {
            emit(Event::Open);
            0
        }
        WM_STOP => {
            // SAFETY: posts WM_QUIT to this thread's queue.
            unsafe { PostQuitMessage(0) };
            0
        }
        // The default would destroy the window and leave the app deaf.
        WM_CLOSE => 0,
        WM_QUERYENDSESSION => 1, // TRUE: never hold the session up
        WM_ENDSESSION => {
            // wParam FALSE: the shutdown was cancelled after all.
            if wparam != 0 {
                emit(Event::SessionEnding);
            }
            0
        }
        _ => {
            if matches!(msg, WM_DISPLAYCHANGE | WM_DPICHANGED | WM_SETTINGCHANGE)
                || msg == taskbar_created()
            {
                emit(Event::DisplayChanged);
            }
            // SAFETY: forwards the arguments this procedure received.
            unsafe { DefWindowProcW(window, msg, wparam, lparam) }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        sync::mpsc::Receiver,
    };

    use windows_sys::Win32::{
        Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0},
        System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
    };

    use super::*;

    /// A shell with no tray icon, and its events.
    pub(crate) fn headless(name: &str) -> (Shell, Receiver<Event>) {
        let (events, received) = mpsc::channel();
        let model = TrayModel {
            state: IconState::Quiet,
            tooltip: String::new(),
            menu: Vec::new(),
        };
        let shell = Shell::spawn(
            name,
            None,
            model,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        )
        .unwrap();
        (shell, received)
    }

    /// The keys are system wide: one test of one run uses them at a time, also across checkouts.
    struct Keys(OwnedHandle);

    impl Keys {
        fn lock() -> Self {
            let name = wide("Local\\mm-platform-test-keys");
            // SAFETY: the name is NUL-terminated; a null result is checked before the wait.
            let mutex = unsafe { CreateMutexW(ptr::null(), 0, name.as_ptr()) };
            assert!(!mutex.is_null());
            // SAFETY: just opened, owned by nothing else.
            let mutex = unsafe { OwnedHandle::from_raw_handle(mutex) };
            // SAFETY: the handle is open. A holder that died leaves it abandoned, which also gives it to us.
            let got = unsafe { WaitForSingleObject(mutex.as_raw_handle(), 60_000) };
            assert!(got == WAIT_OBJECT_0 || got == WAIT_ABANDONED);
            Self(mutex)
        }
    }

    impl Drop for Keys {
        fn drop(&mut self) {
            // SAFETY: this thread holds the mutex.
            unsafe { ReleaseMutex(self.0.as_raw_handle()) };
        }
    }

    fn name(test: &str) -> String {
        format!("mm-test-{test}-{}", std::process::id())
    }

    // Unlikely keys, so that no program on this machine has them.
    fn key(f: u8) -> Hotkey {
        format!("Ctrl+Alt+Shift+F{f}").parse().unwrap()
    }

    #[test]
    fn a_taken_key_is_told_apart_and_the_old_one_stays() {
        let _keys = Keys::lock();
        let (first, _events) = headless(&name("taken-a"));
        let (second, _more) = headless(&name("taken-b"));
        first.set_hotkey(Some(key(22))).unwrap();
        // The same again changes nothing.
        first.set_hotkey(Some(key(22))).unwrap();
        assert!(matches!(
            second.set_hotkey(Some(key(22))),
            Err(HotkeyError::Taken)
        ));

        second.set_hotkey(Some(key(23))).unwrap();
        assert!(matches!(
            first.set_hotkey(Some(key(23))),
            Err(HotkeyError::Taken)
        ));
        // `first` still holds its old key.
        assert!(matches!(
            second.set_hotkey(Some(key(22))),
            Err(HotkeyError::Taken)
        ));

        // A change frees the old key.
        first.set_hotkey(Some(key(24))).unwrap();
        second.set_hotkey(Some(key(22))).unwrap();
        second.set_hotkey(None).unwrap();
        first.set_hotkey(Some(key(22))).unwrap();
    }

    #[test]
    fn a_suspended_key_is_free_until_resumed() {
        let _keys = Keys::lock();
        let (first, _events) = headless(&name("suspend-a"));
        let (second, _more) = headless(&name("suspend-b"));
        first.set_hotkey(Some(key(21))).unwrap();
        first.suspend_hotkey();
        second.set_hotkey(Some(key(21))).unwrap();
        assert!(matches!(first.resume_hotkey(), Err(HotkeyError::Taken)));
        drop(second);
        first.resume_hotkey().unwrap();

        // Recording the same key again ends the suspension too.
        first.suspend_hotkey();
        first.set_hotkey(Some(key(21))).unwrap();
        let (third, _last) = headless(&name("suspend-c"));
        assert!(matches!(
            third.set_hotkey(Some(key(21))),
            Err(HotkeyError::Taken)
        ));
    }

    #[test]
    fn a_dropped_shell_frees_its_key() {
        let _keys = Keys::lock();
        let (first, _events) = headless(&name("drop-a"));
        first.set_hotkey(Some(key(20))).unwrap();
        drop(first);
        let (second, _more) = headless(&name("drop-b"));
        second.set_hotkey(Some(key(20))).unwrap();
    }

    #[test]
    fn refused_keys_do_not_reach_windows() {
        let (shell, _events) = headless(&name("refused"));
        assert!(matches!(
            shell.set_hotkey(Some("Shift+A".parse().unwrap())),
            Err(HotkeyError::NotAllowed)
        ));
        assert!(matches!(
            shell.set_hotkey(Some("Win+L".parse().unwrap())),
            Err(HotkeyError::Reserved)
        ));
    }

    #[test]
    fn messages_become_events() {
        let (shell, events) = headless(&name("events"));
        // SAFETY: plain numbers to a window of this process.
        let send = |msg, wparam| unsafe { SendMessageW(shell.window as HWND, msg, wparam, 0) };
        assert_eq!(send(WM_QUERYENDSESSION, 0), 1);
        send(WM_ENDSESSION, 0); // a cancelled shutdown says nothing
        send(WM_ENDSESSION, 1);
        send(WM_CLOSE, 0);
        send(WM_HOTKEY, 1);
        send(WM_SHOW, 0);
        send(WM_DISPLAYCHANGE, 0);
        // A sent message is handled when the send returns. Windows may send display messages of its own.
        let (display, rest): (Vec<_>, Vec<_>) =
            events.try_iter().partition(|e| *e == Event::DisplayChanged);
        assert!(!display.is_empty());
        assert_eq!(rest, [Event::SessionEnding, Event::Hotkey, Event::Open]);
    }

    #[test]
    fn a_panicking_handler_does_not_end_the_shell() {
        let model = TrayModel {
            state: IconState::Quiet,
            tooltip: String::new(),
            menu: Vec::new(),
        };
        let shell = Shell::spawn(
            &name("panic"),
            None,
            model,
            Box::new(|_| panic!("on purpose")),
        )
        .unwrap();
        // SAFETY: plain numbers to a window of this process.
        unsafe { SendMessageW(shell.window as HWND, WM_SHOW, 0, 0) };
        shell.set_hotkey(None).unwrap();
    }
}
