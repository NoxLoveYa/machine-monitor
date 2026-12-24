//! The stage: every machine, or the one that is meant, with its work as rows of keys on its screen. The bodies and the
//! light around them are one picture that is drawn when something changes; each row is a small picture of its own, so
//! that only the rows are drawn again while their light moves.

use std::ops::Range;

use slint::Image;

use super::{
    Color,
    canvas::{Canvas, Rect},
    contrast::Limit,
    light::{Light, Source},
    machine::{Body, Form},
    material::Material,
    mix,
    row::Row,
};

/// A machine as the stage shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct Look {
    pub form: Form,
    /// Away: on its way into the page.
    pub asleep: bool,
    /// Its work, the most important first.
    pub rows: Vec<Row>,
    /// Of the processor, 0 to 1.
    pub load: f32,
}

/// What the stage is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    /// All machines, with room for words under each.
    All,
    /// One machine with all its work.
    Machine,
    /// The machine of one job: one row, and the rest of the screen for the log.
    Job,
}

/// The picture, in pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Room {
    pub width: usize,
    pub height: usize,
    /// Pixels per logical pixel.
    pub scale: f32,
    /// Where machines may stand, words included.
    pub free: Rect,
    /// The height of the words under every machine.
    pub words: f32,
}

/// A job on a screen: the line for its name, and its keys under it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Lane {
    /// Without height on a screen that is too small for words.
    pub text: Rect,
    pub keys: Rect,
}

/// Where a machine is, in pixels.
#[derive(Debug, Clone, PartialEq)]
pub struct Placed {
    pub body: Body,
    pub lanes: Vec<Lane>,
    /// Jobs that found no place.
    pub left_out: usize,
    /// The free part of the screen: for "3 more", or for the log.
    pub rest: Rect,
}

/// Lengths in logical pixels. The line of a name:
const TEXT: f32 = 16.0;
const TEXT_GAP: f32 = 2.0;
/// Between two jobs.
const LANE_GAP: f32 = 5.0;
/// "2 more".
const MORE: f32 = 16.0;
/// A screen narrower than this shows its rows without names.
const NAMES_FROM: f32 = 190.0;
/// Between two rows of machines.
const FLOOR_GAP: f32 = 14.0;
/// Between two machines, in units.
const BETWEEN: f32 = 0.11;

/// The least and the largest height of the keys, and the largest machine.
fn sizes(focus: Focus) -> (f32, f32, f32) {
    match focus {
        Focus::All => (9.0, 25.0, 660.0),
        Focus::Machine => (11.0, 30.0, 900.0),
        Focus::Job => (12.0, 26.0, 1180.0),
    }
}

/// `count` things in `rows`, the first rows the longer ones.
fn split(count: usize, rows: usize) -> Vec<Range<usize>> {
    let (each, over) = (count / rows, count % rows);
    let mut from = 0;
    let ranges = (0..rows).map(|row| {
        let to = from + each + usize::from(row < over);
        std::mem::replace(&mut from, to)..to
    });
    ranges.collect()
}

/// Places the machines as large as the room lets them, on one to three floors.
pub fn place(looks: &[Look], focus: Focus, room: &Room) -> Vec<Placed> {
    if looks.is_empty() {
        return Vec::new();
    }
    let size = |i: usize| looks[i].form.size(focus == Focus::Job);
    let width = |floor: &Range<usize>| -> f32 {
        let sum: f32 = floor.clone().map(|i| size(i).0).sum();
        sum + (floor.len() - 1) as f32 * BETWEEN
    };
    let gap = FLOOR_GAP * room.scale;
    let tallest = (0..looks.len()).map(|i| size(i).1).fold(0.0, f32::max);
    let unit_on = |floors: usize| {
        let widths = split(looks.len(), floors).into_iter().map(|f| width(&f));
        let widest = widths.fold(0.0, f32::max);
        let height = (room.free.height() - (floors - 1) as f32 * gap) / floors as f32;
        (room.free.width() / widest)
            .min((height - room.words) / tallest)
            .min(sizes(focus).2 * room.scale)
    };
    let mut floors = 1;
    for more in 2..=looks.len().min(3) {
        if unit_on(more) > unit_on(floors) {
            floors = more;
        }
    }
    let unit = unit_on(floors).max(24.0);
    let height = tallest * unit + room.words;
    let all = floors as f32 * (height + gap) - gap;
    let mut top = room.free.y0 + ((room.free.height() - all) / 2.0).max(0.0);
    let mut placed = Vec::new();
    for floor in split(looks.len(), floors) {
        // Some of what is left goes between them; they stay a group.
        let spare = room.free.width() - width(&floor) * unit;
        let extra = (spare / (floor.len() as f32 + 1.0)).clamp(0.0, unit * 0.16);
        let total = width(&floor) * unit + extra * (floor.len() as f32 - 1.0);
        let mut left = (room.free.x0 + room.free.x1 - total) / 2.0;
        for i in floor {
            let bottom = top + tallest * unit;
            let body = Body::new(looks[i].form, unit, focus == Focus::Job, left, bottom);
            placed.push(lanes_on(body, looks[i].rows.len(), focus, room.scale));
            left += (size(i).0 + BETWEEN) * unit + extra;
        }
        top += height + gap;
    }
    placed
}

/// How much larger than usual the words and keys on a screen are: a large machine is read from further away.
fn zoom(unit: f32, focus: Focus) -> f32 {
    let usual = match focus {
        Focus::All => 400.0,
        Focus::Machine => 560.0,
        Focus::Job => 760.0,
    };
    (unit / usual).clamp(1.0, 1.5)
}

fn lanes_on(body: Body, count: usize, focus: Focus, scale: f32) -> Placed {
    let room = body.room();
    let (least, most, _) = sizes(focus);
    let named = room.width() >= NAMES_FROM * scale;
    let scale = scale * zoom(body.unit / scale, focus);
    let (text, text_gap, gap, more) = if named {
        (TEXT, TEXT_GAP, LANE_GAP, MORE)
    } else {
        (0.0, 0.0, 5.0, 0.0)
    };
    let [text, text_gap, gap, more] = [text, text_gap, gap, more].map(|v| (v * scale).round());
    // Never fewer than ten keys, or a row says too little about how far a job is.
    let (least, most) = (least * scale, (most * scale).min(room.width() / 14.0));
    let head = text + text_gap;
    let fit = |space: f32| ((space + gap) / (head + least + gap)).floor().max(0.0) as usize;
    let (shown, space) = if focus == Focus::Job {
        (count.min(1), room.height())
    } else if count <= fit(room.height()) {
        (count, room.height())
    } else {
        // "2 more" needs a line of its own.
        let space = room.height() - more - if named { gap } else { 0.0 };
        (fit(space).min(count), space)
    };
    // Two jobs do not fill a screen; they lie at its top.
    let keys = ((space + gap) / shown.max(1) as f32 - gap - head).clamp(1.0, most);
    let step = head + keys + gap;
    let lanes: Vec<Lane> = (0..shown)
        .map(|i| {
            let top = (room.y0 + i as f32 * step).round();
            let line = Rect {
                y0: top,
                y1: top + text,
                ..room
            };
            let keys = Rect {
                y0: top + head,
                y1: top + head + keys.floor(),
                ..room
            };
            Lane { text: line, keys }
        })
        .collect();
    let rest = Rect {
        y0: lanes.last().map_or(room.y0, |lane| lane.keys.y1 + gap),
        ..room
    };
    Placed {
        body,
        lanes,
        left_out: count - shown,
        rest,
    }
}

/// A row that is drawn again and again: where it goes and what is behind it.
pub struct RowArt {
    pub row: Row,
    pub rect: Rect,
    ground: Canvas,
}

impl RowArt {
    /// The row when its light has come `phase` waves along.
    pub fn image(&self, phase: f32) -> Image {
        let mut canvas = self.ground.clone();
        self.row.draw(&mut canvas, self.ground.whole(), phase);
        canvas.image()
    }
}

/// The light a row gives, as points along it. Together they are as strong on it whatever its length.
fn sources(row: &Row, rect: Rect, reach: f32, strength: f32) -> Vec<Source> {
    let count = (rect.width() / (reach * 0.5)).ceil().max(1.0);
    let step = rect.width() / count;
    let points = (0..count as usize).filter_map(|i| {
        let at = (i as f32 + 0.5) / count;
        let (color, level) = row.light(at);
        (level > 0.0).then(|| Source {
            x: rect.x0 + at * rect.width(),
            y: (rect.y0 + rect.y1) / 2.0,
            color,
            power: strength * level * step / reach,
            reach,
        })
    });
    points.collect()
}

/// Draws the bodies with the light of their rows, and hands back the rows to lay over them.
pub fn draw(
    looks: &[Look],
    placed: &[Placed],
    room: &Room,
    dark: bool,
) -> (Image, Vec<Vec<RowArt>>) {
    let material = Material::of(dark);
    let mut lights = Vec::new();
    for (look, place) in looks.iter().zip(placed) {
        // Wide enough to leave the case, however thin the rows are.
        let reach = place.body.unit * 0.20;
        for (row, lane) in look.rows.iter().zip(&place.lanes) {
            let size = (lane.keys.height() / (place.body.unit * 0.07)).clamp(0.5, 1.2);
            lights.extend(sources(row, lane.keys, reach, 0.85 * size));
        }
    }
    let step = (12.0 * room.scale).max(6.0);
    let light = Light::new(room.width, room.height, step, &lights);
    let mut canvas = Canvas::new(room.width, room.height, material.page);
    if !lights.is_empty() {
        let fade = [150.0, 90.0, 80.0].map(|v| v * room.scale);
        let size = (room.width as f32, room.height as f32);
        let on_page = light.on_page(material, size, fade);
        canvas.lay(
            canvas.whole(),
            |x, y| on_page.at(x, y).1,
            |x, y| on_page.at(x, y).0,
        );
    }
    let awake = |look: &Look| if look.asleep { 0.0 } else { 1.0 };
    for (look, place) in looks.iter().zip(placed) {
        place.body.shadow(&mut canvas, material, awake(look));
    }
    let mut art = Vec::new();
    for (look, place) in looks.iter().zip(placed) {
        let load = if look.asleep { 0.0 } else { look.load };
        let awake = awake(look);
        place.body.draw(&mut canvas, material, &light, awake, load);
        let rows = look.rows.iter().zip(&place.lanes);
        let rows = rows.map(|(row, lane)| RowArt {
            row: *row,
            rect: lane.keys,
            ground: canvas.crop(lane.keys),
        });
        art.push(rows.collect());
    }
    (canvas.image(), art)
}

/// A job on its card: its keys at `on`, on a sheet with their light around them. The page is in the corners.
pub fn card(row: &Row, width: usize, height: usize, scale: f32, dark: bool, on: Rect) -> Image {
    let material = Material::of(dark);
    let mut canvas = Canvas::new(width, height, material.page);
    let lights = sources(row, on, 30.0 * scale, 0.62);
    let light = Light::new(width, height, 6.0 * scale, &lights);
    let limit = Limit::under(material.soft, material.sheet);
    canvas.round(canvas.whole(), 12.0 * scale, 1.0, |x, y| {
        let (color, level) = light.at(x, y);
        let level = limit.level(material.sheet, color, level * material.spill);
        mix(material.sheet, color, level)
    });
    if dark {
        row.draw(&mut canvas, on, 0.0);
    } else {
        row.draw_on_paper(&mut canvas, on);
    }
    canvas.image()
}

/// The mark of a job in a list: its keys alone.
pub fn mark(row: &Row, width: usize, height: usize, ground: Color) -> Image {
    let mut canvas = Canvas::new(width, height, ground);
    let whole = canvas.whole();
    row.draw(&mut canvas, whole, 0.0);
    canvas.image()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::draw::{hues, row::Glow};

    fn look(form: Form, rows: usize) -> Look {
        let row = Row {
            glow: Glow::Running(Some(0.5)),
            hue: hues::ALL[0],
        };
        Look {
            form,
            asleep: false,
            rows: vec![row; rows],
            load: 0.5,
        }
    }

    fn room(width: usize, height: usize) -> Room {
        Room {
            width,
            height,
            scale: 1.0,
            free: Rect::new(32.0, 40.0, width as f32 - 64.0, height as f32 - 80.0),
            words: 60.0,
        }
    }

    #[test]
    fn one_to_six_machines_stand_apart_inside_the_room() {
        let forms = [Form::Desktop, Form::Laptop, Form::Mac];
        for (width, height) in [(760, 300), (1100, 480), (2560, 1200)] {
            let room = room(width, height);
            for (count, focus) in (1..=6)
                .flat_map(|n| [Focus::All, Focus::Machine, Focus::Job].map(|focus| (n, focus)))
            {
                let looks: Vec<Look> = (0..count).map(|i| look(forms[i % 3], i)).collect();
                let placed = place(&looks, focus, &room);
                assert_eq!(placed.len(), count);
                let free = room.free.grow(1.5);
                for (i, place) in placed.iter().enumerate() {
                    let b = place.body.bounds;
                    let floor = b.y1 + room.words;
                    assert!(b.x0 >= free.x0 && b.x1 <= free.x1, "{count}: {b:?}");
                    assert!(b.y0 >= free.y0 && floor <= free.y1, "{count}: {b:?}");
                    for other in &placed[..i] {
                        let o = other.body.bounds;
                        let apart = o.x1 <= b.x0 || o.y1 + room.words <= b.y0;
                        assert!(apart, "{count} at {width}: {o:?} {b:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn rows_lie_on_the_screen_and_the_rest_is_counted() {
        for machines in [3, 6] {
            for count in 0..12 {
                let forms = [Form::Mac, Form::Desktop, Form::Laptop];
                let looks: Vec<Look> = (0..machines).map(|i| look(forms[i % 3], count)).collect();
                for p in place(&looks, Focus::All, &room(1100, 480)) {
                    assert_eq!(p.lanes.len() + p.left_out, count);
                    assert!(p.lanes.len() >= count.min(4), "{count}: {}", p.lanes.len());
                    for lane in &p.lanes {
                        let screen = p.body.screen;
                        assert!(lane.text.y0 >= screen.y0 && lane.keys.y1 <= screen.y1);
                        assert!(lane.keys.height() >= 9.0, "{count}: {lane:?}");
                    }
                    if p.left_out > 0 && machines == 3 {
                        assert!(p.rest.height() >= 15.0, "{:?}", p.rest);
                    }
                }
            }
        }
    }

    #[test]
    fn the_picture_ends_in_the_page() {
        let (width, height) = (700, 420);
        let room = room(width, height);
        let looks = [look(Form::Desktop, 4), look(Form::Mac, 4)];
        let placed = place(&looks, Focus::All, &room);
        for dark in [true, false] {
            let picture = draw(&looks, &placed, &room, dark).0.to_rgb8().unwrap();
            let page = Material::of(dark).page.map(|v| v as u8);
            for (i, p) in picture.as_slice().iter().enumerate() {
                let (x, y) = (i % width, i / width);
                if x == 0 || y == 0 || x == width - 1 || y == height - 1 {
                    assert_eq!([p.r, p.g, p.b], page, "{x} {y}");
                }
            }
        }
    }
}
