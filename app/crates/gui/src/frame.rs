//! The window without a native title bar: the bar of the app is one. The OS keeps doing the work. A drag of the bar goes
//! to the system move loop (snapping included), a drag of an edge to its resize loop, and the shadow and the round
//! corners come from the frame the window still owns. Only on Windows; elsewhere the native frame stays.

use slint::{
    ComponentHandle,
    winit_030::{
        WinitWindowAccessor,
        winit::{
            dpi::LogicalPosition,
            error::ExternalError,
            window::{ResizeDirection, Window},
        },
    },
};

use crate::{Frame, MainWindow, ResizeEdge};

/// Asks for a frameless window that keeps its shadow and its round corners. Call it before the first window exists.
/// False: the native frame stays.
#[cfg(windows)]
pub fn install_backend() -> bool {
    use slint::winit_030::winit::platform::windows::{
        CornerPreference, WindowAttributesExtWindows,
    };

    let selected = slint::BackendSelector::new()
        .backend_name("winit".into())
        .with_winit_window_attributes_hook(|attributes| {
            attributes
                .with_undecorated_shadow(true)
                .with_corner_preference(CornerPreference::Round)
        })
        .select();
    selected
        .inspect_err(|e| log::warn!("the window keeps its native frame: {e}"))
        .is_ok()
}

#[cfg(not(windows))]
pub fn install_backend() -> bool {
    false
}

/// Connects the bar and the edges of `window` to the OS window.
pub fn connect(window: &MainWindow) {
    let frame = window.global::<Frame<'_>>();
    frame.set_custom(true);

    let weak = window.as_weak();
    frame.on_drag(move || with_os_window(&weak, |os| os.drag_window()));

    let weak = window.as_weak();
    frame.on_menu(move |x, y| {
        with_os_window(&weak, |os| {
            os.show_window_menu(LogicalPosition::new(f64::from(x), f64::from(y)));
            Ok(())
        });
    });

    let weak = window.as_weak();
    frame.on_resize(move |edge| {
        with_os_window(&weak, |os| os.drag_resize_window(direction(edge)));
    });

    let weak = window.as_weak();
    frame.on_minimise(move || {
        if let Some(window) = weak.upgrade() {
            window.window().set_minimized(true);
        }
    });

    let weak = window.as_weak();
    frame.on_toggle_maximise(move || {
        if let Some(window) = weak.upgrade() {
            let window = window.window();
            window.set_maximized(!window.is_maximized());
        }
    });

    let weak = window.as_weak();
    frame.on_close(move || {
        if let Some(window) = weak.upgrade() {
            let _ = window.hide();
        }
    });
}

fn with_os_window(
    window: &slint::Weak<MainWindow>,
    request: impl FnOnce(&Window) -> Result<(), ExternalError>,
) {
    let window = window.upgrade();
    if let Some(Some(Err(e))) = window.map(|w| w.window().with_winit_window(request)) {
        log::debug!("the OS refused a request of the window: {e}");
    }
}

fn direction(edge: ResizeEdge) -> ResizeDirection {
    match edge {
        ResizeEdge::North => ResizeDirection::North,
        ResizeEdge::South => ResizeDirection::South,
        ResizeEdge::East => ResizeDirection::East,
        ResizeEdge::West => ResizeDirection::West,
        ResizeEdge::NorthEast => ResizeDirection::NorthEast,
        ResizeEdge::NorthWest => ResizeDirection::NorthWest,
        ResizeEdge::SouthEast => ResizeDirection::SouthEast,
        ResizeEdge::SouthWest => ResizeDirection::SouthWest,
    }
}
