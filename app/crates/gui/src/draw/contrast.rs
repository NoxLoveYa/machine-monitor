//! Text over the light. WCAG AA asks for 4.5:1, so the page under a text may be only so bright (dark theme) or so
//! dark (light theme): the light is bent below that limit instead of being cut there, which would leave a flat spot
//! with an edge. As led-setter does it.

use super::{Color, mix};

/// What the light keeps to: a little over AA for the rounding and the dither of the drawn pixels.
const KEPT: f32 = 4.7;

/// WCAG 2.x relative luminance.
pub fn luminance(c: Color) -> f32 {
    let linear = |v: f32| {
        let v = (v / 255.0).clamp(0.0, 1.0);
        if v <= 0.039_28 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2])
}

pub fn ratio(a: Color, b: Color) -> f32 {
    let (a, b) = (luminance(a) + 0.05, luminance(b) + 0.05);
    a.max(b) / a.min(b)
}

/// The luminance a lit page may have.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Limit {
    /// Under light text.
    AtMost(f32),
    /// Under dark text.
    AtLeast(f32),
}

impl Limit {
    /// The limit for `ground` under `text`.
    pub fn under(text: Color, ground: Color) -> Self {
        let (text, ground) = (luminance(text), luminance(ground));
        if text > ground {
            Self::AtMost((text + 0.05) / KEPT - 0.05)
        } else {
            Self::AtLeast((text + 0.05) * KEPT - 0.05)
        }
    }

    fn holds(self, luminance: f32) -> bool {
        match self {
            Self::AtMost(limit) => luminance <= limit,
            Self::AtLeast(limit) => luminance >= limit,
        }
    }

    /// How much of `light` may be mixed into `ground` when `wanted` (0 to 1) is asked for: the same when it is far
    /// from the limit, and never more than the limit allows.
    pub fn level(self, ground: Color, light: Color, wanted: f32) -> f32 {
        let holds = |t: f32| self.holds(luminance(mix(ground, light, t)));
        if holds(1.0) {
            return wanted;
        }
        let (mut low, mut high) = (0.0f32, 1.0f32);
        for _ in 0..7 {
            let middle = (low + high) / 2.0;
            if holds(middle) {
                low = middle;
            } else {
                high = middle;
            }
        }
        if low <= 0.0 {
            return 0.0;
        }
        let over = wanted / low;
        wanted / (1.0 + over * over * over).cbrt()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::draw::{
        hues,
        material::{DARK, LIGHT},
    };

    #[test]
    fn any_light_leaves_the_text_readable() {
        for material in [&DARK, &LIGHT] {
            let limit = Limit::under(material.soft, material.page);
            for light in hues::ALL.into_iter().chain([hues::FAILED, [255.0; 3]]) {
                for wanted in [0.1, 0.42, 0.74, 1.0] {
                    let kept = limit.level(material.page, light, wanted);
                    assert!(kept <= wanted);
                    let got = ratio(mix(material.page, light, kept), material.soft);
                    assert!(got >= 4.6, "{light:?} at {wanted}: {got}");
                }
            }
        }
    }
}
