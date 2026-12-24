//! The tray icon and its menu, drawn from a [`TrayModel`]. `tray-icon` puts the icon back after an Explorer
//! restart.

use std::{
    cell::RefCell,
    io,
    sync::{Arc, Once},
};

use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem},
};

use super::{Event, emit};

/// A square-or-not picture, 4 bytes per pixel. Windows scales it to the tray's size ([`super::tray_icon_size`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rgba {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// One icon per [`IconState`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Icons {
    pub quiet: Rgba,
    pub working: Rgba,
    pub attention: Rgba,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum IconState {
    #[default]
    Quiet,
    Working,
    /// Something needs a look.
    Attention,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuEntry {
    Action {
        id: &'static str,
        label: String,
    },
    Check {
        id: &'static str,
        label: String,
        checked: bool,
    },
    /// A disabled line of text.
    Status(String),
    Separator,
}

impl MenuEntry {
    fn id(&self) -> Option<&'static str> {
        match self {
            Self::Action { id, .. } | Self::Check { id, .. } => Some(id),
            Self::Status(_) | Self::Separator => None,
        }
    }
}

/// Everything the tray shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayModel {
    pub state: IconState,
    /// Cut to the 127 characters Windows shows.
    pub tooltip: String,
    pub menu: Vec<MenuEntry>,
}

enum Item {
    Action(MenuItem),
    Check(CheckMenuItem),
    Status(MenuItem),
    Separator(PredefinedMenuItem),
}

impl Item {
    fn new(entry: &MenuEntry) -> Self {
        match entry {
            MenuEntry::Action { id, label } => {
                Self::Action(MenuItem::with_id(MenuId::new(id), plain(label), true, None))
            }
            MenuEntry::Check { id, label, checked } => Self::Check(CheckMenuItem::with_id(
                MenuId::new(id),
                plain(label),
                true,
                *checked,
                None,
            )),
            MenuEntry::Status(text) => Self::Status(MenuItem::new(plain(text), false, None)),
            MenuEntry::Separator => Self::Separator(PredefinedMenuItem::separator()),
        }
    }

    fn as_menu_item(&self) -> &dyn IsMenuItem {
        match self {
            Self::Action(item) | Self::Status(item) => item,
            Self::Check(item) => item,
            Self::Separator(item) => item,
        }
    }

    /// Text and check mark of an entry of the same kind.
    fn update(&self, entry: &MenuEntry) {
        match (self, entry) {
            (Self::Action(item), MenuEntry::Action { label, .. }) => item.set_text(plain(label)),
            (Self::Status(item), MenuEntry::Status(text)) => item.set_text(plain(text)),
            (Self::Check(item), MenuEntry::Check { label, checked, .. }) => {
                item.set_text(plain(label));
                item.set_checked(*checked);
            }
            _ => {}
        }
    }
}

/// Menu text as written: `&` would underline the next letter and a tab starts the shortcut column.
fn plain(text: &str) -> String {
    text.replace('&', "&&").replace(['\t', '\r', '\n'], " ")
}

/// At most `units` UTF-16 units, never half a character.
fn cut(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

/// Whether the menu on screen can be updated in place.
fn same_shape(a: &[MenuEntry], b: &[MenuEntry]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            std::mem::discriminant(a) == std::mem::discriminant(b) && a.id() == b.id()
        })
}

struct Tray {
    icon: TrayIcon,
    icons: [Icon; 3],
    items: Vec<Item>,
    shown: TrayModel,
}

thread_local! {
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
}

fn icon(rgba: Rgba) -> io::Result<Icon> {
    Icon::from_rgba(rgba.pixels, rgba.width, rgba.height).map_err(io::Error::other)
}

fn all(icons: Icons) -> io::Result<[Icon; 3]> {
    Ok([
        icon(icons.quiet)?,
        icon(icons.working)?,
        icon(icons.attention)?,
    ])
}

/// Other pictures for the same states.
pub(super) fn set_icons(icons: Icons) {
    TRAY.with(|t| {
        let mut tray = t.borrow_mut();
        let Some(tray) = tray.as_mut() else { return };
        let shown = all(icons).and_then(|icons| {
            let now = icons[tray.shown.state as usize].clone();
            tray.icons = icons;
            tray.icon.set_icon(Some(now)).map_err(io::Error::other)
        });
        if let Err(e) = shown {
            log::warn!("cannot set the tray icon: {e}");
        }
    });
}

fn menu(entries: &[MenuEntry]) -> io::Result<(Menu, Vec<Item>)> {
    let menu = Menu::new();
    let items: Vec<Item> = entries.iter().map(Item::new).collect();
    for item in &items {
        menu.append(item.as_menu_item()).map_err(io::Error::other)?;
    }
    Ok((menu, items))
}

/// The handlers are process wide and can be set once; they look at the calling thread's tray.
fn set_handlers() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        MenuEvent::set_event_handler(Some(Arc::new(|e: MenuEvent| on_menu(&e.id))));
        TrayIconEvent::set_event_handler(Some(|e: TrayIconEvent| {
            // A double click comes with its two clicks, and opening twice is harmless.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                emit(Event::Open);
            }
        }));
    });
}

fn on_menu(clicked: &MenuId) {
    let id = TRAY.with(|t| {
        let tray = t.borrow();
        let tray = tray.as_ref()?;
        let (item, entry, id) =
            tray.items
                .iter()
                .zip(&tray.shown.menu)
                .find_map(|(item, entry)| {
                    let id = entry.id().filter(|id| clicked.0 == *id)?;
                    Some((item, entry, id))
                })?;
        // muda has flipped the check mark; only a new model changes it.
        item.update(entry);
        Some(id)
    });
    if let Some(id) = id {
        emit(Event::Menu(id));
    }
}

/// Creates the tray icon of the calling thread, which must pump messages.
pub(super) fn create(icons: Icons, model: TrayModel) -> io::Result<()> {
    let icons = all(icons)?;
    let (menu, items) = menu(&model.menu)?;
    set_handlers();
    let tray = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .with_tooltip(cut(&model.tooltip, 127))
        .with_icon(icons[model.state as usize].clone())
        .build()
        .map_err(io::Error::other)?;
    TRAY.with(|t| {
        *t.borrow_mut() = Some(Tray {
            icon: tray,
            icons,
            items,
            shown: model,
        });
    });
    Ok(())
}

/// Redraws what differs from the screen.
pub(super) fn apply(model: TrayModel) {
    TRAY.with(|t| {
        let mut tray = t.borrow_mut();
        let Some(tray) = tray.as_mut() else { return };
        if tray.shown == model {
            return;
        }
        if tray.shown.state != model.state {
            let icon = tray.icons[model.state as usize].clone();
            if let Err(e) = tray.icon.set_icon(Some(icon)) {
                log::warn!("cannot set the tray icon: {e}");
            }
        }
        if tray.shown.tooltip != model.tooltip
            && let Err(e) = tray.icon.set_tooltip(Some(cut(&model.tooltip, 127)))
        {
            log::warn!("cannot set the tray tooltip: {e}");
        }
        if same_shape(&tray.shown.menu, &model.menu) {
            for (item, entry) in tray.items.iter().zip(&model.menu) {
                item.update(entry);
            }
        } else {
            match menu(&model.menu) {
                Ok((menu, items)) => {
                    tray.icon.set_menu(Some(Box::new(menu)));
                    tray.items = items;
                }
                Err(e) => {
                    log::warn!("cannot rebuild the tray menu: {e}");
                    return;
                }
            }
        }
        tray.shown = model;
    });
}

/// Removes the icon.
pub(super) fn destroy() {
    let tray = TRAY.with(|t| t.borrow_mut().take());
    drop(tray);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_text_is_shown_as_written() {
        assert_eq!(plain("R&D\tjob\n2"), "R&&D job 2");
    }

    #[test]
    fn the_tooltip_is_cut_between_characters() {
        assert_eq!(cut("abc", 127), "abc");
        assert_eq!(cut("abc", 2), "ab");
        assert_eq!(cut("a\u{1F600}b", 2), "a");
        assert_eq!(cut("a\u{1F600}b", 3), "a\u{1F600}");
    }

    #[test]
    fn a_menu_is_rebuilt_only_when_its_entries_change_kind() {
        let menu = |status: &str, checked| {
            vec![
                MenuEntry::Status(status.into()),
                MenuEntry::Check {
                    id: "autostart",
                    label: "Start with Windows".into(),
                    checked,
                },
            ]
        };
        assert!(same_shape(&menu("a", false), &menu("b", true)));
        assert!(!same_shape(&menu("a", false), &[MenuEntry::Separator]));
        let mut other = menu("a", false);
        other[1] = MenuEntry::Check {
            id: "notices",
            label: "Notices".into(),
            checked: false,
        };
        assert!(!same_shape(&menu("a", false), &other));
    }
}
