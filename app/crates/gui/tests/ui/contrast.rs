//! The words on every page can be read in both themes. What stands on the light is tested where the light is drawn.

use gui::{Tokens, draw::contrast::ratio};
use slint::{Color, ComponentHandle};

use crate::support::{Ctx, samples};

#[test]
fn every_text_has_the_contrast_of_wcag_aa() {
    let c = Ctx::with(samples::busy());
    for dark in [true, false] {
        c.dark(dark);
        let t = c.window.global::<Tokens<'_>>();
        let of = |c: Color| [c.red(), c.green(), c.blue()].map(f32::from);
        // The page, the log, rows under the pointer and bands, menus, dialogs and the palette, and what is
        // chosen in them and the key caps.
        let grounds = [
            t.get_page(),
            t.get_sheet(),
            t.get_tone(),
            t.get_pop(),
            t.get_pop_tone(),
        ];
        let pairs = grounds.map(|g| [(t.get_ink(), g), (t.get_soft(), g)]);
        // What is chosen, the main button, and the toast.
        let chosen = [(t.get_on_ink(), t.get_ink())];
        for (text, ground) in pairs.into_iter().flatten().chain(chosen) {
            let ratio = ratio(of(text), of(ground));
            assert!(ratio >= 4.5, "{text} on {ground}, dark {dark}: {ratio}");
        }
    }
}
