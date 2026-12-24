//! What the tray shows: the icon's state, the tooltip and the menu.

use platform::shell::{IconState, Icons, MenuEntry, Rgba, TrayModel};

use crate::protocol::Counts;

/// The menu's ids.
pub(super) const OPEN: &str = "open";
pub(super) const AUTOSTART: &str = "autostart";
pub(super) const QUIT: &str = "quit";

/// What the engine said last.
#[derive(Debug, Default)]
pub(super) struct Status {
    sentence: String,
    counts: Counts,
    /// The engine cannot work or is gone.
    trouble: Option<String>,
}

impl Status {
    /// A view or a status: the engine works.
    pub fn heard(&mut self, sentence: &str, counts: &Counts) {
        sentence.clone_into(&mut self.sentence);
        self.counts = counts.clone();
        self.trouble = None;
    }

    pub fn problem(&mut self, title: &str) {
        self.trouble = Some(title.to_owned());
    }

    pub fn ended(&mut self) {
        // What it said about why is better than this.
        self.trouble
            .get_or_insert_with(|| "The engine stopped".to_owned());
    }

    fn icon(&self) -> IconState {
        if self.trouble.is_some() || self.counts.unread > 0 || self.counts.failed > 0 {
            IconState::Attention
        } else if self.counts.running > 0 {
            IconState::Working
        } else {
            IconState::Quiet
        }
    }

    pub fn model(&self, start_with_windows: bool) -> TrayModel {
        let sentence = match self.trouble.as_deref().unwrap_or(&self.sentence) {
            "" => "Looking for your machines",
            said => said,
        };
        let action = |id, label: &str| MenuEntry::Action {
            id,
            label: label.into(),
        };
        TrayModel {
            state: self.icon(),
            tooltip: sentence.into(),
            menu: vec![
                action(OPEN, "Open"),
                MenuEntry::Status(sentence.into()),
                MenuEntry::Separator,
                MenuEntry::Check {
                    id: AUTOSTART,
                    label: "Start with Windows".into(),
                    checked: start_with_windows,
                },
                MenuEntry::Separator,
                action(QUIT, "Quit"),
            ],
        }
    }
}

/// Stand-ins, a dot each, until the app has icons of its own.
pub(super) fn icons() -> Icons {
    let dot = |r: u8, g: u8, b: u8| {
        let pixels = (0..32 * 32)
            .flat_map(|i| {
                let (x, y): (i32, i32) = (i % 32 - 16, i / 32 - 16);
                [r, g, b, if x * x + y * y < 196 { 255 } else { 0 }]
            })
            .collect();
        Rgba {
            width: 32,
            height: 32,
            pixels,
        }
    };
    Icons {
        quiet: dot(128, 128, 128),
        working: dot(40, 120, 240),
        attention: dot(230, 120, 30),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_look_is_needed_for_unread_failed_or_an_engine_in_trouble() {
        let counts = |running, failed, unread| Counts {
            running,
            failed,
            unread,
            ..Counts::default()
        };
        let mut status = Status::default();
        assert_eq!(status.icon(), IconState::Quiet);
        assert_eq!(status.model(false).tooltip, "Looking for your machines");
        for (said, icon) in [
            (counts(0, 0, 0), IconState::Quiet),
            (counts(2, 0, 0), IconState::Working),
            (counts(2, 1, 0), IconState::Attention),
            (counts(0, 0, 1), IconState::Attention),
        ] {
            status.heard("Said", &said);
            assert_eq!(status.icon(), icon, "{said:?}");
        }
        status.heard("Said", &counts(0, 0, 0));
        status.ended();
        assert_eq!(status.icon(), IconState::Attention);
        assert_eq!(status.model(true).tooltip, "The engine stopped");
        status.problem("No config");
        status.ended();
        assert_eq!(status.model(true).tooltip, "No config");
        status.heard("Said", &counts(0, 0, 0));
        assert_eq!(status.icon(), IconState::Quiet);
    }
}
