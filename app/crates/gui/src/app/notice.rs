//! What needs a look now. With the window in front it is a message at the bottom with "Open"; else it is handed on, to
//! become a notice of Windows. The seam for that is [`Notices`] out and [`App::notice_clicked`] back.

use std::{collections::VecDeque, rc::Rc};

use super::App;
use crate::protocol::{Notice, Request, Target, Tone};

/// Shows a notice outside of the window: the tray. A click on it comes back to [`App::notice_clicked`] with its `id`.
/// It is asked only while the window is not in front and the setting is on.
pub trait Notices {
    fn show(&self, notice: &Notice);
}

/// How many notices can still be clicked: Windows keeps them for days.
const KEPT: usize = 50;

#[derive(Default)]
pub(crate) struct NoticeState {
    /// The window has the focus of the OS.
    pub in_front: bool,
    /// Newest last.
    sent: VecDeque<(String, Target)>,
    /// The one the message at the bottom is about.
    pub shown: Option<String>,
}

impl App {
    /// Where notices go while the window is not in front.
    pub fn set_notices(&self, notices: Rc<dyn Notices>) {
        *self.notices.borrow_mut() = Some(notices);
    }

    /// The window got the focus of the OS, or lost it.
    pub fn set_in_front(&self, in_front: bool) {
        self.state.borrow_mut().notice.in_front = in_front;
    }

    pub(super) fn notice(&self, notice: Notice) {
        ::log::debug!("notice: {}", notice.title);
        let in_front = {
            let mut s = self.state.borrow_mut();
            let kept = &mut s.notice.sent;
            kept.retain(|(id, _)| *id != notice.id);
            kept.push_back((notice.id.clone(), notice.target.clone()));
            if kept.len() > KEPT {
                kept.pop_front();
            }
            s.notice.in_front && s.window_visible
        };
        if in_front {
            self.state.borrow_mut().notice.shown = Some(notice.id);
            let bad = matches!(notice.tone, Tone::Failed | Tone::Warn);
            self.show_toast(&notice.title, "Open", bad);
        } else if self.prefs().settings().notices
            && let Some(notices) = self.notices.borrow().clone()
        {
            notices.show(&notice);
        }
    }

    /// The button of the message at the bottom.
    pub(super) fn open_noticed(&self) {
        let id = self.state.borrow_mut().notice.shown.take();
        if let Some(id) = id {
            self.notice_clicked(&id);
        }
    }

    /// Opens what the notice with this id is about, and marks it as read. The caller brings the window to the front.
    pub fn notice_clicked(&self, id: &str) {
        let target = {
            let s = self.state.borrow();
            let sent = s.notice.sent.iter().find(|(sent, _)| sent == id);
            // One of an earlier run of the app is still in the list.
            sent.map(|(_, target)| target.clone())
                .or_else(|| s.alert(id).map(|a| a.target.clone()))
        };
        let Some(target) = target else {
            self.go(crate::Screen::Alerts);
            return;
        };
        self.open_target(&target);
        if self.state.borrow().alert(id).is_some() {
            self.read_alert(id);
        } else {
            self.wire.send(&Request::Read { id: id.to_owned() });
        }
    }
}
