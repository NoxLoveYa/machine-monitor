//! Jobs counted in keys, one for each, so that a longer row is more jobs. They have the light of a machine's own keys,
//! not the hue of a project: here the machines are compared. What a key says is in its height, never in colour alone.

use slint::Image;

use super::{
    Color,
    canvas::{Canvas, Rect},
    material::Material,
    mix,
    row::draw_key,
};
use crate::protocol::RowJobs;

/// A key is at most this much wider than high.
const WIDE: f32 = 1.1;
/// The height of a key by what it says: went where it was meant to, went elsewhere, is on no machine.
const HEIGHTS: [f32; 3] = [1.0, 0.55, 0.3];

/// The colours of the three kinds of keys.
pub fn colors(material: &Material) -> [Color; 3] {
    [0.10, 0.30, 0.42].map(|page| mix(material.load, material.page, page))
}

/// The step from one key to the next and the gap in it, in whole pixels, when `most` keys have to fit.
fn step(most: u32, width: f32, height: f32) -> (f32, f32) {
    let step = (width / most.max(1) as f32).floor();
    let step = step.clamp(2.0, (height * WIDE).round().max(2.0));
    (step, (step * 0.14).round().max(1.0))
}

/// `most` is the count of the longest row beside it: all of them have keys of one size. The picture is as high as its
/// highest key, up to `height`.
pub fn draw(jobs: RowJobs, most: u32, width: usize, height: usize, dark: bool) -> Image {
    let material = Material::of(dark);
    let (step, gap) = step(most, width as f32, height as f32);
    let kinds = [jobs.planned, jobs.other, jobs.none];
    let heights = HEIGHTS.map(|part| (height as f32 * part).round().max(1.0));
    let highest = kinds.iter().position(|count| *count > 0).unwrap_or(0);
    let mut canvas = Canvas::new(width.max(1), heights[highest] as usize, material.page);
    let bottom = canvas.whole().y1;
    let mut left = 0.0;
    for ((count, height), color) in kinds.into_iter().zip(heights).zip(colors(material)) {
        for _ in 0..count {
            let key = Rect::new(left, bottom - height, step - gap, height);
            draw_key(&mut canvas, key, color);
            left += step;
        }
    }
    canvas.image()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::draw::{
        contrast::ratio,
        material::{DARK, LIGHT},
    };

    /// The keys at this height of a picture: how many times it goes from the page to a key.
    fn keys(jobs: RowJobs, most: u32, from_bottom: usize) -> usize {
        let (width, height) = (480, 16);
        let image = draw(jobs, most, width, height, true);
        let pixels = image.to_rgb8().unwrap();
        let Some(y) = (image.size().height as usize).checked_sub(from_bottom) else {
            return 0;
        };
        let row = &pixels.as_slice()[y * width..][..width];
        let lit = |x: usize| f32::from(row[x].r) > DARK.page[0] + 8.0;
        (0..width)
            .filter(|x| lit(*x) && (*x == 0 || !lit(x - 1)))
            .count()
    }

    #[test]
    fn every_job_is_a_key_and_its_height_says_where_it_went() {
        for (planned, other, none) in [(1, 0, 0), (0, 2, 1), (32, 5, 3), (90, 15, 5)] {
            let jobs = RowJobs {
                planned,
                other,
                none,
            };
            let all = planned + other + none;
            for most in [all, 110] {
                let [low, middle, high] = [2, 7, 13].map(|y| keys(jobs, most, y) as u32);
                assert_eq!((low, middle, high), (all, planned + other, planned));
            }
        }
    }

    #[test]
    fn keys_stand_out_from_the_page() {
        for material in [&DARK, &LIGHT] {
            for color in colors(material) {
                let got = ratio(color, material.page);
                assert!(got >= 3.0, "{color:?}: {got}");
            }
        }
    }

    #[test]
    fn no_job_and_no_room_are_no_trouble() {
        draw(RowJobs::default(), 0, 0, 0, true);
        let many = RowJobs {
            planned: 900,
            ..RowJobs::default()
        };
        draw(many, 900, 40, 3, false);
    }
}
