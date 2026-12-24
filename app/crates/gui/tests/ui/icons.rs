//! The icons: the file beside the source is what the code draws, and pictures of all of them to look at.

use std::path::Path;

use gui::draw::icon::{app_icon, ico, tray_icons};
use platform::shell::Rgba;

/// After a change of the drawing: `MM_ICON=1 cargo test -p gui --test ui icons` writes the file.
#[test]
fn the_icon_of_the_app_is_the_one_that_is_drawn() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/icon.ico");
    if std::env::var_os("MM_ICON").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, ico()).unwrap();
    }
    let kept = std::fs::read(&path).unwrap();
    assert!(kept == ico(), "draw app/assets/icon.ico again");
}

/// A picture to put others on.
struct Sheet {
    width: usize,
    pixels: Vec<u8>,
}

impl Sheet {
    fn put(&mut self, icon: &Rgba, left: usize, top: usize, times: usize) {
        let side = icon.width as usize;
        for y in 0..side * times {
            for x in 0..side * times {
                let from = (y / times * side + x / times) * 4;
                let to = ((top + y) * self.width + left + x) * 3;
                let on = f32::from(icon.pixels[from + 3]) / 255.0;
                for i in 0..3 {
                    let under = f32::from(self.pixels[to + i]);
                    let over = f32::from(icon.pixels[from + i]);
                    self.pixels[to + i] = (under + (over - under) * on).round() as u8;
                }
            }
        }
    }
}

/// Each size as it is and enlarged, on a dark and on a light taskbar.
#[test]
fn pictures_of_the_icons() {
    let Some(dir) = std::env::var_os("MM_SHOTS") else {
        return;
    };
    let write = |name: &str, sheet: &Sheet| {
        let file = std::fs::File::create(Path::new(&dir).join(name)).unwrap();
        let height = sheet.pixels.len() / 3 / sheet.width;
        let mut encoder = png::Encoder::new(file, sheet.width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgb);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&sheet.pixels).unwrap();
    };
    let taskbars = |half: usize, height: usize| {
        let line = [vec![28u8; half * 3], vec![238; half * 3]].concat();
        Sheet {
            width: half * 2,
            pixels: line.repeat(height),
        }
    };

    let mut sheet = taskbars(620, 800);
    for left in [0, 620] {
        for (row, size) in [16, 20, 24, 32].into_iter().enumerate() {
            let icons = tray_icons(size);
            let top = 20 + row * 195;
            for (i, icon) in [&icons.quiet, &icons.working, &icons.attention]
                .into_iter()
                .enumerate()
            {
                sheet.put(icon, left + 20, top + i * 40, 1);
                let times = 160 / size as usize;
                sheet.put(icon, left + 80 + i * 180, top, times);
            }
        }
    }
    write("tray-icons.png", &sheet);

    let mut sheet = taskbars(660, 300);
    for left in [0, 660] {
        let mut x = left + 20;
        for size in [256, 128, 64, 48, 40] {
            sheet.put(&app_icon(size), x, 20, 1);
            x += size as usize + 16;
        }
    }
    write("app-icon.png", &sheet);
}
