//! The load of the last minutes: a line with a fill under it, in the colours of text. Load is no work, so it has none of
//! the colours of the work.

use slint::Image;

use super::{
    canvas::{Canvas, cover},
    material::Material,
    mix, smooth,
};

/// `values` are 0 to 100, the oldest first; one that is missing leaves a hole. It lies on a sheet.
pub fn draw(values: &[Option<f64>], width: usize, height: usize, scale: f32, dark: bool) -> Image {
    let material = Material::of(dark);
    let ground = mix(material.sheet, material.ink, 0.055);
    let mut canvas = Canvas::new(width.max(1), height.max(1), material.sheet);
    let whole = canvas.whole();
    let radius = 8.0 * scale;
    canvas.round(whole, radius, 1.0, |_, _| ground);
    if values.len() < 2 {
        return canvas.image();
    }
    let h = height as f32;
    let pad = 5.0 * scale;
    let line = 1.6 * scale;
    let step = width as f32 / (values.len() - 1) as f32;
    let y_of = |v: f64| h - pad - (v as f32 / 100.0).clamp(0.0, 1.0) * (h - 2.0 * pad);
    // Its height at every column, between the samples along a smooth curve.
    let curve: Vec<Option<f32>> = (0..width + 2)
        .map(|x| {
            let at = x as f32 / step;
            let i = (at as usize).min(values.len() - 2);
            let (a, b) = (y_of(values[i]?), y_of(values[i + 1]?));
            Some(a + (b - a) * smooth(at - i as f32))
        })
        .collect();
    let slope = |i: usize| match (curve[i.saturating_sub(1)], curve[i + 1]) {
        (Some(a), Some(b)) => (b - a) / 2.0,
        _ => 0.0,
    };
    let inside = |x: f32, y: f32| cover(whole.distance(radius, x, y));
    canvas.lay(
        whole,
        |x, y| {
            curve[x as usize].map_or(0.0, |top| {
                cover(top - y) * inside(x, y) * (0.20 - 0.12 * (y - top) / h)
            })
        },
        |_, _| material.ink,
    );
    canvas.lay(
        whole,
        |x, y| {
            curve[x as usize].map_or(0.0, |top| {
                let off = (y - top).abs() / slope(x as usize).hypot(1.0);
                cover(off - line / 2.0) * inside(x, y)
            })
        },
        |_, _| material.ink,
    );
    canvas.image()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn few_values_and_holes_are_no_trouble() {
        let holes = vec![Some(-4.0), None, Some(900.0), Some(20.0)];
        for values in [vec![], vec![Some(5.0)], vec![None; 9], holes] {
            let image = draw(&values, 120, 40, 1.0, true);
            assert_eq!(image.size().width, 120);
        }
    }

    #[test]
    fn high_load_is_drawn_higher() {
        let light = |value: f64, y: usize| {
            let image = draw(&[Some(value); 10], 60, 40, 1.0, true);
            image.to_rgb8().unwrap().as_slice()[y * 60 + 30].r
        };
        assert!(light(95.0, 6) > light(10.0, 6) + 60);
    }
}
