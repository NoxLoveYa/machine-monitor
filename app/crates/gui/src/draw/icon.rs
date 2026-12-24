//! The icons of the tray and of the app: a small machine with its work on the screen, in the greys and the lights of
//! the stage. The case is a grey that stands out on a dark and on a light taskbar, so one picture does for both.

use platform::shell::{Icons, Rgba};

use super::{
    Color,
    canvas::{Canvas, Rect},
    hues, material, mix,
    row::{Glow, Row},
};

/// The case, top and bottom.
const CASE: [Color; 2] = [[158.0, 149.0, 137.0], [126.0, 117.0, 105.0]];
/// The sizes in the icon of the app, as Windows asks for them from 100 % to 400 %.
const SIZES: [u32; 9] = [16, 20, 24, 32, 40, 48, 64, 128, 256];
/// From here on a row has keys, as on the stage; below they would be dust.
const KEYS_FROM: u32 = 48;

/// What the screen shows. Each has a shape of its own, so that nobody has to tell the colours apart.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Face {
    /// Nothing.
    Quiet,
    /// Two rows of work.
    Working,
    /// An exclamation mark on red.
    Attention,
}

/// The icons of the tray, `size` pixels wide and high. Ask for the size the taskbar shows (`SM_CXSMICON`: 16 at 100 %,
/// 32 at 200 %): they are drawn on its pixels, and any scaling blurs them.
pub fn tray_icons(size: u32) -> Icons {
    Icons {
        quiet: machine(size, Face::Quiet),
        working: machine(size, Face::Working),
        attention: machine(size, Face::Attention),
    }
}

/// The icon of the app.
pub fn app_icon(size: u32) -> Rgba {
    machine(size, Face::Working)
}

fn machine(size: u32, face: Face) -> Rgba {
    let side = size.max(8) as f32;
    let px = |part: f32| (side * part).round().max(1.0);
    // Even, as the icon is or is not: then the stand and the mark are exactly in the middle.
    let centred = |wanted: f32, within: f32| {
        let half = ((within - wanted) / 2.0).round();
        (within - 2.0 * half).max(1.0)
    };

    let small = size < KEYS_FROM;
    let rim = if small { px(0.095) } else { px(0.055) };
    let foot_height = px(0.07);
    let neck_height = px(if small { 0.07 } else { 0.10 });
    let body_height = px(if small { 0.77 } else { 0.70 });
    let top = ((side - body_height - neck_height - foot_height) / 2.0).floor();
    let body = Rect::new(0.0, top, side, body_height);
    let neck = centred(px(0.24), side);
    let neck = Rect::new((side - neck) / 2.0, body.y1, neck, neck_height);
    let foot = centred(px(0.56), side);
    let foot = Rect::new((side - foot) / 2.0, neck.y1, foot, foot_height);
    let radius = side * 0.115;
    let screen = body.grow(-rim);

    // The shape alone, white on black: how much of each pixel there is.
    let mut shape = Canvas::new(size as usize, size as usize, [0.0; 3]);
    let white = |_: f32, _: f32| [255.0; 3];
    shape.round(body, radius, 1.0, white);
    shape.round(neck, 0.0, 1.0, white);
    shape.round(foot, foot_height * 0.4, 1.0, white);

    let mut canvas = Canvas::new(size as usize, size as usize, CASE[0]);
    let all = Rect::new(0.0, 0.0, side, side);
    canvas.round(all, 0.0, 1.0, |_, y| mix(CASE[0], CASE[1], y / side));
    if !small {
        // The case stands in front of its stand.
        let shade = Rect::new(neck.x0, neck.y0, neck.width(), neck_height);
        canvas.round(shade, 0.0, 0.35, |_, _| material::PLATE);
    }
    let plate = match face {
        Face::Attention => mix(hues::FAILED, hues::EMBER, 0.65),
        _ => material::PLATE,
    };
    canvas.round(screen, (radius - rim).max(1.0), 1.0, |_, _| plate);
    match face {
        Face::Quiet => {}
        Face::Working if small => bars(&mut canvas, screen),
        Face::Working => keys(&mut canvas, screen),
        Face::Attention => {
            let (width, height) = (screen.width(), screen.height());
            let thick = centred((height * 0.2).max(2.0).round(), width);
            let pad = (height * 0.14).round().max(1.0);
            let left = screen.x0 + (width - thick) / 2.0;
            let gap = (height * 0.12).round().max(1.0);
            let dot = Rect::new(left, screen.y1 - pad - thick, thick, thick);
            let stem_top = screen.y0 + pad;
            let stem = Rect::new(left, stem_top, thick, dot.y0 - gap - stem_top);
            for part in [stem, dot] {
                let round = if small { 0.0 } else { thick * 0.25 };
                canvas.round(part, round, 1.0, |_, _| material::DARK.ink);
            }
        }
    }

    let pixels = canvas.pixels.iter().zip(&shape.pixels);
    let pixels = pixels.flat_map(|(color, on)| {
        let [r, g, b] = color.map(|v| v.round() as u8);
        [r, g, b, on[0].round() as u8]
    });
    Rgba {
        width: size,
        height: size,
        pixels: pixels.collect(),
    }
}

/// Two jobs, one further than the other.
fn bars(canvas: &mut Canvas, screen: Rect) {
    let height = screen.height();
    let bar = (height * 0.25).round().max(1.0);
    let pad = ((height - 2.0 * bar) / 4.0).round().max(1.0);
    let width = screen.width() - 2.0 * pad;
    let rows = [
        (screen.y0 + pad, 1.0, hues::ALL[0]),
        (screen.y1 - pad - bar, 0.6, hues::ALL[1]),
    ];
    for (y, part, hue) in rows {
        let bar = Rect::new(screen.x0 + pad, y, (width * part).round(), bar);
        canvas.round(bar, 0.0, 1.0, |_, _| hue);
    }
}

/// Three jobs as rows of keys.
fn keys(canvas: &mut Canvas, screen: Rect) {
    let pad = (screen.height() * 0.12).round();
    let gap = (screen.height() * 0.09).round();
    let height = ((screen.height() - 2.0 * pad - 2.0 * gap) / 3.0).floor();
    let rows = [
        (0.8, hues::ALL[0]),
        (1.0, hues::ALL[1]),
        (0.4, hues::ALL[2]),
    ];
    for (i, (part, hue)) in rows.into_iter().enumerate() {
        let y = screen.y0 + pad + i as f32 * (height + gap);
        let at = Rect::new(screen.x0 + pad, y, screen.width() - 2.0 * pad, height);
        let row = Row {
            glow: Glow::Running(Some(part)),
            hue,
        };
        row.draw(canvas, at, 0.0);
    }
}

/// The icon of the app in every size, as an `.ico` file: `app/assets/icon.ico` is this.
pub fn ico() -> Vec<u8> {
    let pictures = SIZES.map(|size| bitmap(&app_icon(size)));
    let mut file = Vec::new();
    for word in [0, 1, SIZES.len() as u16] {
        file.extend(word.to_le_bytes());
    }
    let mut at = 6 + 16 * SIZES.len();
    for (size, picture) in SIZES.iter().zip(&pictures) {
        // 256 is written as 0.
        let side = (size % 256) as u8;
        file.extend([side, side, 0, 0, 1, 0, 32, 0]);
        file.extend((picture.len() as u32).to_le_bytes());
        file.extend((at as u32).to_le_bytes());
        at += picture.len();
    }
    file.extend(pictures.iter().flatten());
    file
}

/// A picture as an icon file has it: a header, BGRA from the bottom up, and a mask of one bit that only programs
/// without alpha read.
fn bitmap(icon: &Rgba) -> Vec<u8> {
    let (width, height) = (icon.width, icon.height);
    let mut all = Vec::new();
    // The mask counts as the other half of the height.
    for word in [40, width, height * 2] {
        all.extend(word.to_le_bytes());
    }
    all.extend([1, 0, 32, 0]);
    all.extend([0; 24]);
    let lines = icon.pixels.chunks_exact(width as usize * 4);
    for line in lines.clone().rev() {
        for p in line.as_chunks::<4>().0 {
            all.extend([p[2], p[1], p[0], p[3]]);
        }
    }
    for line in lines.rev() {
        let mut bits = vec![0u8; width.div_ceil(32) as usize * 4];
        for (x, p) in line.as_chunks::<4>().0.iter().enumerate() {
            if p[3] < 128 {
                bits[x / 8] |= 128 >> (x % 8);
            }
        }
        all.extend(bits);
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::draw::contrast::{luminance, ratio};

    const TASKBARS: [Color; 2] = [[28.0; 3], [238.0; 3]];

    fn at(icon: &Rgba, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * icon.width + x) * 4) as usize;
        icon.pixels[i..i + 4].try_into().unwrap()
    }

    #[test]
    fn the_case_stands_out_on_a_dark_and_a_light_taskbar() {
        // WCAG asks for 3:1 for what is no text.
        for taskbar in TASKBARS {
            let case = mix(CASE[0], CASE[1], 0.5);
            assert!(ratio(case, taskbar) >= 2.9, "{}", ratio(case, taskbar));
        }
    }

    #[test]
    fn the_three_differ_without_their_colours() {
        for size in [16, 20, 24, 32] {
            let Icons {
                quiet,
                working,
                attention,
            } = tray_icons(size);
            for (a, b) in [
                (&quiet, &working),
                (&quiet, &attention),
                (&working, &attention),
            ] {
                let differ = (0..size * size).filter(|i| {
                    let light = |icon| {
                        let [r, g, b, _] = at(icon, i % size, i / size);
                        luminance([r, g, b].map(f32::from))
                    };
                    (light(a) - light(b)).abs() > 0.15
                });
                let part = differ.count() as f32 / (size * size) as f32;
                assert!(part > 0.06, "{size}: only {part} of the pixels");
            }
        }
    }

    #[test]
    fn small_ones_are_drawn_on_whole_pixels() {
        for size in [16, 20, 24, 32] {
            let icons = tray_icons(size);
            for icon in [&icons.quiet, &icons.working, &icons.attention] {
                assert_eq!(icon.pixels.len() as u32, size * size * 4);
                // The left half is the right half, but for the work.
                for y in 0..size {
                    for x in 0..size / 2 {
                        let same = at(icon, x, y)[3] == at(icon, size - 1 - x, y)[3];
                        assert!(same, "{size}: {x} {y}");
                    }
                }
            }
            let mark = &icons.attention;
            let row = |y| (0..size).filter(move |x| at(mark, *x, y)[1] > 200).count();
            assert!((0..size).any(|y| row(y) >= 2), "{size}: a mark");
        }
    }

    #[test]
    fn the_file_has_every_size() {
        let file = ico();
        assert_eq!(file[..6], [0, 0, 1, 0, SIZES.len() as u8, 0]);
        let mut end = 6 + 16 * SIZES.len();
        for (i, size) in SIZES.iter().enumerate() {
            let entry = &file[6 + 16 * i..][..16];
            assert_eq!(u32::from(entry[0]), size % 256);
            let word = |i| u32::from_le_bytes(entry[i..i + 4].try_into().unwrap()) as usize;
            assert_eq!(word(12), end);
            end += word(8);
        }
        assert_eq!(file.len(), end);
    }
}
