//! A job as a row of keys, shaded like the caps of led-setter's keyboard: a skirt, a dished face, light from above.
//! They are lit from the left as far as the job is, and the light moves slowly along them while it runs.

use std::f32::consts::TAU;

use super::{
    Color,
    canvas::{Canvas, Rect, cover},
    hues, smooth,
};

/// How a row is lit.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Glow {
    /// Runs: lit up to this part of it, or by a slow wave when nobody knows how far it is.
    Running(Option<f32>),
    Waiting,
    Failed,
    /// It ended well or was stopped.
    Over,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Row {
    pub glow: Glow,
    pub hue: Color,
}

/// The face lies inside its skirt: this far from the sides, the top and the bottom, in heights of the key.
const FACE: [f32; 3] = [0.10, 0.055, 0.17];
const RADIUS: f32 = 0.17;
const FACE_RADIUS: f32 = 0.12;
/// A key is this much wider than high.
const WIDE: f32 = 1.22;
/// Light left in the keys a job has not reached.
const AHEAD: f32 = 0.17;
/// Keys from one crest of the light to the next.
const WAVE: f32 = 11.0;

impl Row {
    fn color(&self) -> Color {
        match self.glow {
            Glow::Running(_) => self.hue,
            // A breath of its project, or a waiting row would be nobody's.
            Glow::Waiting => super::mix(hues::WAITING, self.hue, 0.10),
            Glow::Failed => hues::FAILED,
            Glow::Over => hues::OVER,
        }
    }

    /// Whether its light moves.
    pub fn moves(&self) -> bool {
        matches!(self.glow, Glow::Running(_))
    }

    /// How bright key `i` of `count` is when the light has come `phase` waves along.
    fn brightness(&self, i: usize, count: usize, phase: f32) -> f32 {
        let wave = ((i as f32 / WAVE - phase) * TAU).sin();
        match self.glow {
            Glow::Running(Some(part)) => {
                // The key it is at is lit in part.
                let on = smooth(part.clamp(0.0, 1.0) * count as f32 - i as f32);
                AHEAD + (0.90 + 0.07 * wave - AHEAD) * on
            }
            Glow::Running(None) => 0.34 + 0.44 * (0.5 + 0.5 * wave).powi(2),
            _ => 1.0,
        }
    }

    /// The colour and the strength of its light on what is around it, at a part of its width.
    pub fn light(&self, at: f32) -> (Color, f32) {
        match self.glow {
            Glow::Running(Some(part)) if at <= part => (self.hue, 1.0),
            Glow::Running(Some(_)) => (self.hue, 0.10),
            Glow::Running(None) => (self.hue, 0.55),
            Glow::Waiting => (self.hue, 0.04),
            Glow::Failed => (hues::EMBER, 0.60),
            Glow::Over => (self.hue, 0.0),
        }
    }

    /// On a light card a key without light is light, too.
    fn on_paper(&self, brightness: f32) -> Color {
        match self.glow {
            Glow::Running(_) => {
                let on = ((brightness - AHEAD) / (0.9 - AHEAD)).clamp(0.0, 1.0);
                super::mix(hues::PAPER, self.hue, on)
            }
            Glow::Waiting => super::mix(hues::PAPER_WAITING, self.hue, 0.10),
            Glow::Failed => hues::FAILED,
            Glow::Over => hues::PAPER,
        }
    }

    pub fn draw(&self, canvas: &mut Canvas, rect: Rect, phase: f32) {
        self.keys(canvas, rect, |i, count| {
            let brightness = self.brightness(i, count, phase);
            self.color().map(|v| v * brightness)
        });
    }

    /// The same on a light card, where the light stands still.
    pub fn draw_on_paper(&self, canvas: &mut Canvas, rect: Rect) {
        self.keys(canvas, rect, |i, count| {
            self.on_paper(self.brightness(i, count, 0.0))
        });
    }

    fn keys(&self, canvas: &mut Canvas, rect: Rect, color: impl Fn(usize, usize) -> Color) {
        let height = rect.height();
        let gap = (height * 0.16).clamp(1.0, 5.0).round();
        let count = ((rect.width() + gap) / (height * WIDE + gap))
            .round()
            .max(1.0);
        let step = (rect.width() + gap) / count;
        let count = count as usize;
        for i in 0..count {
            let left = rect.x0 + i as f32 * step;
            let key = Rect::new(left, rect.y0, step - gap, height).whole();
            draw_key(canvas, key, color(i, count));
        }
    }
}

pub(super) fn draw_key(canvas: &mut Canvas, rect: Rect, color: Color) {
    let height = rect.height();
    let [side, top, bottom] = FACE.map(|v| v * height);
    let face = Rect {
        x0: rect.x0 + side,
        y0: rect.y0 + top,
        x1: rect.x1 - side,
        y1: rect.y1 - bottom,
    };
    // What is hardly lit has no bright dish either.
    let strongest = color[0].max(color[1]).max(color[2]);
    let dish = 255.0 * (0.3 + 0.7 * (strongest / 160.0).min(1.0));
    canvas.round(rect, RADIUS * height, 1.0, |x, y| {
        let t = (y - rect.y0) / height;
        let dark = if t < 0.7 {
            0.05 + 0.13 * t / 0.7
        } else {
            0.18 + 0.24 * (t - 0.7) / 0.3
        };
        let on_face = cover(face.distance(FACE_RADIUS * height, x, y));
        let light = 0.04 + 0.16 * ((y - face.y0) / face.height()).clamp(0.0, 1.0);
        let scale = (1.0 - on_face) * (1.0 - dark) + on_face * (1.0 - light);
        color.map(|v| (v * scale + on_face * light * dish).min(255.0))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(part: Option<f32>) -> Row {
        Row {
            glow: Glow::Running(part),
            hue: hues::ALL[0],
        }
    }

    #[test]
    fn as_many_keys_are_lit_as_the_job_is_far() {
        for lit in 0..=10 {
            let row = row(Some(lit as f32 / 10.0));
            let bright = (0..10).filter(|i| row.brightness(*i, 10, 0.3) > 0.8);
            assert_eq!(bright.count(), lit);
        }
        // More than all is all.
        assert!(row(Some(7.0)).brightness(9, 10, 0.0) > 0.8);
    }

    #[test]
    fn a_row_of_no_size_is_no_trouble() {
        let mut canvas = Canvas::new(8, 8, [0.0; 3]);
        row(None).draw(&mut canvas, Rect::default(), 0.0);
        row(None).draw(&mut canvas, Rect::new(2.0, 2.0, 1.0, 1.0), 0.0);
    }
}
