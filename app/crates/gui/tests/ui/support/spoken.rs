//! What a screen reader finds in the window: the controls by their names, where they are, and which has the focus.
//! Slint has no public way to ask, so this reads the tree that its accessibility reads.

use std::ops::ControlFlow;

pub use slint::private_unstable_api::re_exports::AccessibleRole;
use slint::{
    ComponentHandle,
    private_unstable_api::re_exports::{AccessibleStringProperty, ItemRc, WindowInner},
};

#[derive(Debug, Clone, PartialEq)]
pub struct Spoken {
    pub role: AccessibleRole,
    pub name: String,
    pub value: String,
    pub enabled: bool,
    /// Left, top, right and bottom in the window.
    pub place: [f32; 4],
}

impl Spoken {
    fn of(item: &ItemRc) -> Self {
        let text = |what| {
            item.accessible_string_property(what)
                .unwrap_or_default()
                .to_string()
        };
        let own = item.geometry();
        let at = item.map_to_window(own.origin);
        Self {
            role: item.accessible_role(),
            name: text(AccessibleStringProperty::Label),
            value: text(AccessibleStringProperty::Value),
            enabled: text(AccessibleStringProperty::Enabled) != "false",
            place: [at.x, at.y, at.x + own.size.width, at.y + own.size.height],
        }
    }

    pub fn middle(&self) -> (f32, f32) {
        let [left, top, right, bottom] = self.place;
        ((left + right) / 2.0, (top + bottom) / 2.0)
    }
}

fn items(window: &impl ComponentHandle) -> Vec<ItemRc> {
    let inner = WindowInner::from_pub(window.window());
    // A dialog covers the window from its corner, so its places are those of the window. Those of a menu are its own.
    let popups = inner.active_popups();
    let popups = popups.iter().map(|popup| popup.component.clone());
    let mut all = Vec::new();
    for tree in std::iter::once(inner.component()).chain(popups) {
        ItemRc::new_root(tree).visit_descendants(|item| {
            if item.is_accessible() && item.is_visible() {
                all.push(item.clone());
            }
            ControlFlow::<()>::Continue(())
        });
    }
    all
}

/// Everything with a role and a name, in the order of Tab. The text of a button has no role.
pub fn spoken(window: &impl ComponentHandle) -> Vec<Spoken> {
    let all = items(window).into_iter().map(|item| Spoken::of(&item));
    all.filter(|s| s.role != AccessibleRole::None && !s.name.is_empty())
        .collect()
}

/// The name of the control with the focus, or nothing.
pub fn focused(window: &impl ComponentHandle) -> String {
    let focus = WindowInner::from_pub(window.window())
        .focus_item
        .borrow()
        .upgrade();
    let Some(focus) = focus else {
        return String::new();
    };
    let has_it = |item: &ItemRc| {
        *item == focus
            || item
                .visit_descendants(|inner| match *inner == focus {
                    true => ControlFlow::Break(()),
                    false => ControlFlow::Continue(()),
                })
                .is_some()
    };
    // The innermost one comes last.
    let around = items(window).into_iter().filter(has_it);
    let names = around.map(|item| Spoken::of(&item).name);
    let mut names = names.filter(|name| !name.is_empty());
    names.next_back().unwrap_or_default()
}
