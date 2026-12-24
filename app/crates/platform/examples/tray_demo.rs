//! A manual try: an empty window, the tray icon and the global key.
//!
//! `cargo run --example tray_demo -- [Ctrl+Alt+M] [--tray]`
//!
//! The window starts hidden. The key shows and hides it, its close button hides it, the tray's Quit (or a
//! `WM_APP` message to the window) ends the demo. A second start shows the first one's window.

use std::{mem, ptr, sync::Mutex};

use platform::{
    autostart::TRAY_ARG,
    hotkey::Hotkey,
    shell::{Event, IconState, Icons, MenuEntry, Notice, Rgba, Shell, TrayModel},
    single_instance, window,
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    Graphics::Gdi::{COLOR_WINDOW, HBRUSH},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext},
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, MSG, PostMessageW,
            PostQuitMessage, RegisterClassExW, TranslateMessage, WM_APP, WM_CLOSE, WNDCLASSEXW,
            WS_OVERLAPPEDWINDOW,
        },
    },
};

const NAME: &str = "machine-monitor-demo";

static SHELL: Mutex<Option<Shell>> = Mutex::new(None);

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn dot(r: u8, g: u8, b: u8) -> Rgba {
    let pixels = (0..32 * 32)
        .flat_map(|i| {
            let (x, y) = (i % 32 - 16, i / 32 - 16);
            [r, g, b, if x * x + y * y < 196 { 255 } else { 0 }]
        })
        .collect();
    Rgba {
        width: 32,
        height: 32,
        pixels,
    }
}

fn model(state: IconState, autostart: bool) -> TrayModel {
    let sentence = match state {
        IconState::Quiet => "All quiet",
        IconState::Working => "2 jobs running",
        IconState::Attention => "A job failed",
    };
    let action = |id, label: &str| MenuEntry::Action {
        id,
        label: label.into(),
    };
    TrayModel {
        state,
        tooltip: format!("Machine monitor demo: {sentence}"),
        menu: vec![
            action("open", "Open"),
            MenuEntry::Status(sentence.into()),
            MenuEntry::Check {
                id: "autostart",
                label: "Start with Windows".into(),
                checked: autostart,
            },
            MenuEntry::Separator,
            action("state", "Next icon state"),
            action("notice", "Test notice"),
            action("quit", "Quit"),
        ],
    }
}

/// Runs on the shell's thread.
fn on_event(event: Event, hwnd: isize) {
    static VIEW: Mutex<(IconState, bool)> = Mutex::new((IconState::Quiet, false));
    println!("{event:?}");
    let change = |f: fn(&mut (IconState, bool))| {
        let Ok(mut view) = VIEW.lock() else { return };
        f(&mut view);
        if let Some(shell) = SHELL.lock().ok().as_deref().and_then(Option::as_ref) {
            shell.set_tray(model(view.0, view.1));
        }
    };
    match event {
        Event::Hotkey => println!("{:?}", window::toggle(hwnd)),
        Event::Open | Event::Menu("open") | Event::NoticeClicked(_) => {
            println!("foreground: {}", window::show(hwnd));
        }
        // The demo only flips the mark: it writes no autostart entry.
        Event::Menu("autostart") => change(|v| v.1 = !v.1),
        Event::Menu("state") => change(|v| {
            v.0 = match v.0 {
                IconState::Quiet => IconState::Working,
                IconState::Working => IconState::Attention,
                IconState::Attention => IconState::Quiet,
            }
        }),
        Event::Menu("notice") => {
            if let Some(shell) = SHELL.lock().ok().as_deref().and_then(Option::as_ref) {
                shell.notify(Notice {
                    id: "demo".into(),
                    title: "Machine monitor demo".into(),
                    text: "Click me to open the window.".into(),
                });
            }
        }
        // SAFETY: posts a plain message to our window.
        Event::Menu("quit") | Event::SessionEnding => unsafe {
            PostMessageW(hwnd as HWND, WM_APP, 0, 0);
        },
        Event::Menu(_) | Event::DisplayChanged => {}
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CLOSE => {
            window::hide(hwnd as isize);
            0
        }
        WM_APP => {
            // SAFETY: ends this thread's message loop.
            unsafe { PostQuitMessage(0) };
            0
        }
        // SAFETY: forwards the arguments this procedure received.
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn hidden_window() -> std::io::Result<HWND> {
    let (class, title) = (wide(NAME), wide("Machine monitor demo"));
    // SAFETY: the strings outlive the calls, the class structure is fully set (zero is "none"), and all other
    // arguments are plain values.
    let hwnd = unsafe {
        let instance = GetModuleHandleW(ptr::null());
        let mut wc: WNDCLASSEXW = mem::zeroed();
        wc.cbSize = mem::size_of::<WNDCLASSEXW>() as u32;
        wc.lpfnWndProc = Some(window_proc);
        wc.hInstance = instance;
        wc.hbrBackground = (COLOR_WINDOW + 1) as usize as HBRUSH;
        wc.lpszClassName = class.as_ptr();
        RegisterClassExW(&wc);
        CreateWindowExW(
            0,
            class.as_ptr(),
            title.as_ptr(),
            WS_OVERLAPPEDWINDOW,
            200,
            200,
            640,
            420,
            ptr::null_mut(),
            ptr::null_mut(),
            instance,
            ptr::null(),
        )
    };
    if hwnd.is_null() {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(hwnd)
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let in_tray = args.iter().any(|a| a == TRAY_ARG);
    let key: Hotkey = match args.iter().find(|a| *a != TRAY_ARG) {
        Some(text) => text.parse()?,
        None => Hotkey::DEFAULT,
    };
    // SAFETY: plain call, before any window exists. A toolkit does this itself.
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let Some(_guard) = single_instance::acquire(NAME, !in_tray)? else {
        println!("already running");
        return Ok(());
    };
    let hwnd = hidden_window()?;
    let handle = hwnd as isize;
    let icons = Icons {
        quiet: dot(128, 128, 128),
        working: dot(40, 120, 240),
        attention: dot(230, 60, 40),
    };
    let shell = Shell::start(NAME, icons, model(IconState::Quiet, false), move |event| {
        on_event(event, handle);
    })?;
    match shell.set_hotkey(Some(key)) {
        Ok(()) => println!("key: {} (window {handle})", key.display_name()),
        Err(e) => println!("{}: {e}", key.display_name()),
    }
    if let Ok(mut slot) = SHELL.lock() {
        *slot = Some(shell);
    }

    // SAFETY: MSG is plain data and `msg` a valid out pointer.
    unsafe {
        let mut msg: MSG = mem::zeroed();
        while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    // Drop the shell outside the lock: the icon and the key go with it.
    let shell = SHELL.lock().ok().and_then(|mut slot| slot.take());
    drop(shell);
    println!("bye");
    Ok(())
}
