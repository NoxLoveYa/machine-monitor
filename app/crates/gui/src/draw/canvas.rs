//! A picture in floating point: shapes with soft edges laid over each other, dithered once at the end, so that a dark
//! gradient has no bands.

use slint::{Image, Rgb8Pixel, SharedPixelBuffer};

use super::{Color, mix};

const BAYER: [[u8; 8]; 8] = [
    [0, 32, 8, 40, 2, 34, 10, 42],
    [48, 16, 56, 24, 50, 18, 58, 26],
    [12, 44, 4, 36, 14, 46, 6, 38],
    [60, 28, 52, 20, 62, 30, 54, 22],
    [3, 35, 11, 43, 1, 33, 9, 41],
    [51, 19, 59, 27, 49, 17, 57, 25],
    [15, 47, 7, 39, 13, 45, 5, 37],
    [63, 31, 55, 23, 61, 29, 53, 21],
];

/// Left, top, right and bottom, in pixels.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Rect {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}

impl Rect {
    pub fn new(x: f32, y: f32, width: f32, height: f32) -> Self {
        Self {
            x0: x,
            y0: y,
            x1: x + width,
            y1: y + height,
        }
    }

    pub fn width(&self) -> f32 {
        self.x1 - self.x0
    }

    pub fn height(&self) -> f32 {
        self.y1 - self.y0
    }

    pub fn grow(&self, by: f32) -> Self {
        Self {
            x0: self.x0 - by,
            y0: self.y0 - by,
            x1: self.x1 + by,
            y1: self.y1 + by,
        }
    }

    /// On whole pixels, so that straight edges are sharp.
    pub fn whole(&self) -> Self {
        Self {
            x0: self.x0.round(),
            y0: self.y0.round(),
            x1: self.x1.round(),
            y1: self.y1.round(),
        }
    }

    /// Distance to the outline with corners of `radius`: negative inside.
    pub fn distance(&self, radius: f32, x: f32, y: f32) -> f32 {
        let (hw, hh) = (self.width() / 2.0, self.height() / 2.0);
        let r = radius.min(hw).min(hh).max(0.0);
        let qx = (x - self.x0 - hw).abs() - hw + r;
        let qy = (y - self.y0 - hh).abs() - hh + r;
        qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
    }
}

/// How much of a pixel lies inside an outline that is `distance` from its middle.
pub fn cover(distance: f32) -> f32 {
    (0.5 - distance).clamp(0.0, 1.0)
}

/// The error function to 5e-4 (Abramowitz and Stegun 7.1.27): the edge of a blurred box.
fn erf(x: f32) -> f32 {
    let a = x.abs();
    let d = 1.0 + a * (0.278_393 + a * (0.230_389 + a * (0.000_972 + a * 0.078_108)));
    (1.0 - 1.0 / (d * d * d * d)).copysign(x)
}

#[derive(Debug, Clone)]
pub struct Canvas {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<Color>,
}

impl Canvas {
    pub fn new(width: usize, height: usize, color: Color) -> Self {
        Self {
            width,
            height,
            pixels: vec![color; width * height],
        }
    }

    /// Lays `color` over every pixel in `bounds`, as much as `strength` says there (0 to 1).
    pub fn lay(
        &mut self,
        bounds: Rect,
        strength: impl Fn(f32, f32) -> f32,
        color: impl Fn(f32, f32) -> Color,
    ) {
        let clip = |v: f32, most: usize| (v.max(0.0) as usize).min(most);
        let (x0, x1) = (
            clip(bounds.x0.floor(), self.width),
            clip(bounds.x1.ceil(), self.width),
        );
        let (y0, y1) = (
            clip(bounds.y0.floor(), self.height),
            clip(bounds.y1.ceil(), self.height),
        );
        for y in y0..y1 {
            let row = &mut self.pixels[y * self.width..][..self.width];
            for (x, pixel) in row.iter_mut().enumerate().take(x1).skip(x0) {
                let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
                let s = strength(fx, fy);
                if s > 0.002 {
                    *pixel = mix(*pixel, color(fx, fy), s.min(1.0));
                }
            }
        }
    }

    /// A rounded box.
    pub fn round(
        &mut self,
        rect: Rect,
        radius: f32,
        alpha: f32,
        color: impl Fn(f32, f32) -> Color,
    ) {
        let on = |x, y| cover(rect.distance(radius, x, y)) * alpha;
        self.lay(rect.grow(1.0), on, color);
    }

    /// A blurred box: a shadow.
    pub fn blurred(&mut self, rect: Rect, blur: f32, alpha: f32, color: Color) {
        let edge = |v: f32, a: f32, b: f32| {
            let k = blur * std::f32::consts::SQRT_2;
            (erf((v - a) / k) - erf((v - b) / k)) / 2.0
        };
        let on = |x, y| edge(x, rect.x0, rect.x1) * edge(y, rect.y0, rect.y1) * alpha;
        self.lay(rect.grow(blur * 3.0), on, |_, _| color);
    }

    pub fn whole(&self) -> Rect {
        Rect::new(0.0, 0.0, self.width as f32, self.height as f32)
    }

    /// A part of it as a picture of its own. What lies outside is black.
    pub fn crop(&self, rect: Rect) -> Self {
        let mut part = Self::new(
            rect.width().max(1.0) as usize,
            rect.height().max(1.0) as usize,
            [0.0; 3],
        );
        let (left, top) = (rect.x0 as i64, rect.y0 as i64);
        for (i, pixel) in part.pixels.iter_mut().enumerate() {
            let (x, y) = (
                left + (i % part.width) as i64,
                top + (i / part.width) as i64,
            );
            if x >= 0 && y >= 0 && x < self.width as i64 && y < self.height as i64 {
                *pixel = self.pixels[y as usize * self.width + x as usize];
            }
        }
        part
    }

    pub fn image(&self) -> Image {
        Image::from_rgb8(self.buffer())
    }

    pub fn buffer(&self) -> SharedPixelBuffer<Rgb8Pixel> {
        let mut out = SharedPixelBuffer::<Rgb8Pixel>::new(self.width as u32, self.height as u32);
        let rows = out.make_mut_slice().chunks_exact_mut(self.width.max(1));
        for (y, (row, from)) in rows
            .zip(self.pixels.chunks_exact(self.width.max(1)))
            .enumerate()
        {
            let dither = &BAYER[y & 7];
            for (x, (to, c)) in row.iter_mut().zip(from).enumerate() {
                let d = (f32::from(dither[x & 7]) + 0.5) / 64.0;
                let [r, g, b] = c.map(|v| (v + d) as u8);
                *to = Rgb8Pixel { r, g, b };
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_colour_stays_exactly_itself() {
        let canvas = Canvas::new(9, 9, [23.0, 0.0, 255.0]);
        assert!(
            canvas
                .buffer()
                .as_slice()
                .iter()
                .all(|p| (p.r, p.g, p.b) == (23, 0, 255))
        );
    }

    #[test]
    fn a_box_covers_its_inside_and_nothing_else() {
        let mut canvas = Canvas::new(20, 20, [0.0; 3]);
        canvas.round(Rect::new(5.0, 5.0, 10.0, 10.0), 3.0, 1.0, |_, _| [200.0; 3]);
        let at = |x: usize, y: usize| canvas.pixels[y * 20 + x][0];
        assert_eq!((at(10, 10), at(5, 10), at(4, 10)), (200.0, 200.0, 0.0));
        assert!(at(5, 5) < 100.0, "a round corner");
        // Off the picture is no trouble.
        canvas.round(Rect::new(-50.0, -9.0, 60.0, 10.0), 3.0, 1.0, |_, _| {
            [9.0; 3]
        });
    }
}
