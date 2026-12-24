//! The pictures of the app: the machines on the stage with the light of their work (`scene`), the picture of a job on
//! its card, the load of the last minutes, and jobs counted in keys. The keys, the case and the light follow led-setter's drawn keyboard.

pub mod canvas;
pub mod contrast;
pub mod graph;
pub mod hues;
pub mod icon;
pub mod light;
pub mod machine;
pub mod material;
pub mod row;
pub mod scene;
pub mod tally;

/// A colour with channels 0 to 255.
pub type Color = [f32; 3];

pub fn mix(a: Color, b: Color, t: f32) -> Color {
    std::array::from_fn(|i| a[i] + (b[i] - a[i]) * t)
}

pub fn smooth(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

pub fn to_slint(c: Color) -> slint::Color {
    let [r, g, b] = c.map(|v| v.round() as u8);
    slint::Color::from_rgb_u8(r, g, b)
}
