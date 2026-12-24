//! One machine: where its parts are, and its body without the work on its screen. A machine is `unit` wide at its lid
//! or monitor; every other length is a part of that.

use super::{
    Color,
    canvas::{Canvas, Rect, cover},
    contrast::Limit,
    light::Light,
    material::{DARK, Material, PLATE},
    mix, smooth,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Form {
    /// A monitor with the computer beside it.
    Desktop,
    Laptop,
    /// Rounder and lighter, with a notch in its screen.
    Mac,
}

impl Form {
    pub fn of(form: &str, os: &str) -> Self {
        match (form, os) {
            ("laptop", "macos") => Self::Mac,
            ("laptop", _) => Self::Laptop,
            // A missing form is no reason to guess a lid.
            _ => Self::Desktop,
        }
    }

    /// What it takes from side to side, and from the top to the floor.
    pub fn size(self, wide: bool) -> (f32, f32) {
        let lid = lid(wide);
        match self {
            Self::Desktop => (1.0 + TOWER_GAP + TOWER, lid + NECK),
            Self::Laptop | Self::Mac => (DECK_WIDTH, lid + deck(wide) + LIP),
        }
    }

    fn bezel(self) -> f32 {
        match self {
            Self::Desktop => 0.019,
            Self::Laptop => 0.025,
            Self::Mac => 0.018,
        }
    }

    fn radius(self) -> f32 {
        match self {
            Self::Desktop => 0.024,
            Self::Laptop => 0.026,
            Self::Mac => 0.044,
        }
    }
}

const TOWER: f32 = 0.22;
const TOWER_GAP: f32 = 0.045;
const NECK: f32 = 0.125;
const DECK_WIDTH: f32 = 1.12;
const LIP: f32 = 0.016;

/// A `wide` machine has its log on the screen.
fn lid(wide: bool) -> f32 {
    if wide { 0.52 } else { 0.645 }
}

fn deck(wide: bool) -> f32 {
    if wide { 0.085 } else { 0.15 }
}

/// A machine in its place, in pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Body {
    pub form: Form,
    pub unit: f32,
    pub bounds: Rect,
    pub lid: Rect,
    /// The screen, where the work is.
    pub screen: Rect,
    deck: f32,
}

impl Body {
    /// Stands on `floor` with its left side at `left`.
    pub fn new(form: Form, unit: f32, wide: bool, left: f32, floor: f32) -> Self {
        let (width, height) = form.size(wide);
        let bounds = Rect::new(left, floor - height * unit, width * unit, height * unit).whole();
        let lid_left = match form {
            Form::Desktop => left,
            _ => left + (DECK_WIDTH - 1.0) / 2.0 * unit,
        };
        let lid = Rect::new(lid_left, bounds.y0, unit, lid(wide) * unit).whole();
        let side = (form.bezel() * unit).round();
        let chin = match form {
            Form::Desktop => side * 1.9,
            Form::Laptop => side * 1.5,
            Form::Mac => side,
        };
        let screen = Rect {
            x0: lid.x0 + side,
            y0: lid.y0 + side,
            x1: lid.x1 - side,
            y1: lid.y1 - chin.round(),
        };
        Self {
            form,
            unit,
            bounds,
            lid,
            screen,
            deck: deck(wide) * unit,
        }
    }

    /// The part of the screen the work may take: under the notch of a Mac.
    pub fn room(&self) -> Rect {
        let pad = (self.unit * 0.018).max(5.0).round();
        let mut room = self.screen.grow(-pad);
        if self.form == Form::Mac {
            room.y0 += (self.notch().height() - pad * 0.4).max(0.0).round();
        }
        room
    }

    fn notch(&self) -> Rect {
        let width = self.unit * 0.13;
        let middle = (self.screen.x0 + self.screen.x1) / 2.0;
        Rect::new(
            middle - width / 2.0,
            self.screen.y0,
            width,
            self.unit * 0.026,
        )
        .whole()
    }

    fn tower(&self) -> Rect {
        let left = self.lid.x1 + TOWER_GAP * self.unit;
        let height = (0.66 * self.unit).min(self.bounds.height());
        Rect::new(left, self.bounds.y1 - height, TOWER * self.unit, height).whole()
    }

    /// The shadows, before any body is drawn.
    pub fn shadow(&self, canvas: &mut Canvas, material: &Material, awake: f32) {
        let (color, strength) = material.shadow;
        let u = self.unit;
        let floor = self.bounds.y1;
        let strength = strength * (0.55 + 0.45 * awake);
        let under = |x0: f32, x1: f32| Rect {
            x0: x0 + u * 0.02,
            y0: floor - u * 0.02,
            x1: x1 - u * 0.02,
            y1: floor + u * 0.012,
        };
        let mut lay = |rect: Rect, blur: f32, part: f32| {
            canvas.blurred(rect, blur * u, strength * part, color);
        };
        match self.form {
            Form::Desktop => {
                let middle = (self.lid.x0 + self.lid.x1) / 2.0;
                lay(under(middle - u * 0.2, middle + u * 0.2), 0.018, 0.9);
                let tower = self.tower();
                lay(under(tower.x0, tower.x1), 0.02, 1.0);
                lay(tower.grow(-u * 0.02), 0.05, 0.5);
            }
            _ => lay(under(self.bounds.x0, self.bounds.x1), 0.02, 1.0),
        }
        let mut lid = self.lid;
        lid.y0 += u * 0.05;
        lay(lid, 0.05, 0.6);
    }

    /// Everything but the work. `awake` 0 fades it into the page: it is off.
    pub fn draw(
        &self,
        canvas: &mut Canvas,
        material: &Material,
        light: &Light,
        awake: f32,
        load: f32,
    ) {
        let paint = Paint {
            material,
            light,
            awake,
        };
        match self.form {
            Form::Desktop => {
                self.stand(canvas, &paint);
                self.computer(canvas, &paint, load);
            }
            _ => self.deck(canvas, &paint, load),
        }
        let radius = self.form.radius() * self.unit;
        paint.case(canvas, self.lid, radius, self.unit, self.form == Form::Mac);
        self.plate(canvas, &paint);
    }

    fn plate(&self, canvas: &mut Canvas, paint: &Paint<'_>) {
        let radius = (self.form.radius() - self.form.bezel() * 0.6).max(0.010) * self.unit;
        let asleep = paint.asleep(PLATE);
        let screen = self.screen;
        let limit = Limit::under(DARK.soft, asleep);
        // A dark line where the screen sinks into the case.
        let rim = 0.5 * paint.awake;
        canvas.round(screen.grow(1.0), radius + 1.0, rim, |_, _| [0.0; 3]);
        canvas.round(screen, radius, 1.0, |x, y| {
            let (color, level) = paint.light.at(x, y);
            // The ground between the keys has their light, and names stand on it.
            let near = mix(
                asleep,
                color,
                limit.level(asleep, color, 0.34 * level * level),
            );
            // A breath of the room on the glass, from the top left.
            let across = (x - screen.x0) / screen.width();
            let down = (y - screen.y0) / screen.height();
            mix(
                near,
                [255.0; 3],
                0.030 * smooth(1.0 - (across + down) * 0.8),
            )
        });
        if self.form == Form::Mac {
            let notch = self.notch();
            let mut tall = notch;
            tall.y0 -= self.unit * 0.03;
            let color = paint.case_color(0.0, true);
            let r = self.unit * 0.012;
            canvas.lay(
                notch.grow(1.0),
                |x, y| cover(tall.distance(r, x, y)) * cover(screen.y0 - y),
                |x, y| paint.lit(color, x, y, 1.0),
            );
        }
    }

    fn stand(&self, canvas: &mut Canvas, paint: &Paint<'_>) {
        let u = self.unit;
        let middle = (self.lid.x0 + self.lid.x1) / 2.0;
        let floor = self.bounds.y1;
        let half = u * 0.055;
        let neck = Rect {
            x0: middle - half,
            y0: self.lid.y1 - 1.0,
            x1: middle + half,
            y1: floor - u * 0.03,
        };
        let color = paint.case_color(1.0, false);
        canvas.round(neck, 0.0, 1.0, |x, y| {
            // Under the monitor it is in its shadow, and round at the sides.
            let down = smooth((y - neck.y0) / (u * 0.07));
            let side = (x - middle) / half;
            let dark = 0.45 * (1.0 - down) + 0.28 * side * side;
            paint.lit(paint.darker(color, dark * 2.2), x, y, 0.8)
        });
        // The foot lies on the floor, seen from a little above.
        let foot = Slab {
            middle,
            top: floor - u * 0.052,
            bottom: floor - u * 0.012,
            half: [u * 0.165, u * 0.20],
        };
        let lip = Rect {
            x0: middle - u * 0.20,
            y0: foot.bottom - u * 0.010,
            x1: middle + u * 0.20,
            y1: floor,
        };
        canvas.round(lip, u * 0.010, 1.0, |x, y| {
            paint.lit(paint.lip(), x, y, 0.6)
        });
        foot.draw(canvas, u * 0.012, |x, y, v| {
            paint.lit(paint.case_color(0.15 + 0.6 * v, false), x, y, 1.0)
        });
    }

    fn computer(&self, canvas: &mut Canvas, paint: &Paint<'_>, load: f32) {
        let u = self.unit;
        let tower = self.tower();
        paint.case(canvas, tower, u * 0.022, u, false);
        // The front: a panel set in, with the light of the processor as high as its load.
        let panel = Rect {
            x0: tower.x0 + u * 0.022,
            y0: tower.y0 + u * 0.022,
            x1: tower.x1 - u * 0.022,
            y1: tower.y1 - u * 0.034,
        }
        .whole();
        let ground = paint.case_color(0.9, false);
        canvas.round(panel, u * 0.012, 1.0, |x, y| {
            let t = (y - panel.y0) / panel.height();
            paint.lit(paint.darker(ground, 0.55 + 0.35 * t), x, y, 0.9)
        });
        // Thin slots for the air.
        let step = (u * 0.020).max(4.0).round();
        let line = (u * 0.0055).max(1.0);
        let mut top = panel.y0 + step;
        while top < panel.y1 - step * 0.8 {
            let slot = Rect::new(panel.x0 + u * 0.022, top, panel.width() * 0.52, line);
            canvas.round(slot, line / 2.0, 0.75, |x, y| {
                paint.lit(paint.darker(ground, 1.9), x, y, 0.5)
            });
            top += step;
        }
        let gauge = Rect::new(
            panel.x1 - u * 0.042,
            panel.y0 + step,
            (u * 0.016).max(3.0),
            panel.height() - 2.0 * step,
        )
        .whole();
        let r = gauge.width() / 2.0;
        canvas.round(gauge, r, 1.0, |_, _| paint.asleep(paint.material.slot));
        if load > 0.0 {
            let mut lit = gauge;
            lit.y0 = gauge.y1 - (gauge.height() * load.min(1.0)).max(gauge.width());
            canvas.round(lit, r, 0.88, |_, _| paint.material.load);
        }
    }

    fn deck(&self, canvas: &mut Canvas, paint: &Paint<'_>, load: f32) {
        let u = self.unit;
        let middle = (self.bounds.x0 + self.bounds.x1) / 2.0;
        let bottom = self.bounds.y1 - LIP * u;
        let mac = self.form == Form::Mac;
        let lip = Rect {
            y0: bottom - u * 0.02,
            ..self.bounds
        };
        canvas.round(lip, u * 0.016, 1.0, |x, y| {
            let t = ((y - bottom) / (LIP * u)).clamp(0.0, 1.0);
            paint.lit(mix(paint.lip(), [0.0; 3], 0.25 * t), x, y, 0.5)
        });
        let slab = Slab {
            middle,
            top: bottom - self.deck,
            bottom,
            half: [u * 0.49, self.bounds.width() / 2.0],
        };
        slab.draw(canvas, u * 0.014, |x, y, v| {
            // Near the hinge it is in the shadow of the lid.
            let shadow = 0.30 * (1.0 - smooth(v * 5.0));
            let base = mix(paint.case_color(0.25 + 0.55 * v, mac), [0.0; 3], shadow);
            paint.lit(base, x, y, 1.25)
        });
        self.keys(canvas, paint, &slab, load);
        // The place to open the lid.
        let notch = Rect::new(middle - u * 0.075, bottom, u * 0.15, LIP * u * 0.55);
        canvas.round(notch, LIP * u * 0.4, 0.55, |_, _| {
            paint.asleep(mix(paint.lip(), [0.0; 3], 0.5))
        });
    }

    fn keys(&self, canvas: &mut Canvas, paint: &Paint<'_>, slab: &Slab, load: f32) {
        const COLUMNS: [f32; 4] = [14.0, 13.0, 12.0, 9.0];
        const FIRST: f32 = 0.13;
        const LAST: f32 = 0.66;
        /// Half of the keyboard, and of the pad, in halves of the deck.
        const SIDE: f32 = 0.9;
        const PAD: f32 = 0.20;
        let height = slab.bottom - slab.top;
        let rows = COLUMNS.len() as f32;
        let high = height * (LAST - FIRST) / rows;
        // Lit from the left as far as its processor is busy: the gauge of a laptop.
        let key = paint.asleep(paint.material.key);
        let lit = mix(key, paint.material.load, 0.62);
        let front = 2.0 * SIDE * load.clamp(0.0, 1.0) - SIDE;
        slab.lay(
            canvas,
            |across, v| {
                let row = (v - FIRST) / (LAST - FIRST) * rows;
                if !(0.0..rows).contains(&row) || across.abs() > SIDE {
                    return 0.0;
                }
                let columns = COLUMNS[row as usize];
                let place = (across + SIDE) / (2.0 * SIDE) * columns;
                // The space bar takes the middle of the last row.
                let bar = row >= rows - 1.0 && (3.0..6.0).contains(&place);
                let edge = if bar {
                    (place - 3.0).min(6.0 - place)
                } else {
                    place.fract().min(1.0 - place.fract())
                };
                // In pixels, so that every key has the same gap.
                let dx = edge * 2.0 * SIDE * slab.half_at(v) / columns;
                let dy = row.fract().min(1.0 - row.fract()) * high;
                let gap = (high * 0.13).clamp(0.5, 3.0);
                cover(gap - dx) * cover(gap - dy) * (0.55 + 0.45 * paint.awake)
            },
            |x, y| {
                let half = slab.half_at((y - slab.top) / height);
                let on = load > 0.0 && (x - slab.middle) / half < front;
                paint.lit(if on { lit } else { key }, x, y, if on { 0.5 } else { 1.0 })
            },
        );
        let ground = paint.darker(paint.case_color(0.6, self.form == Form::Mac), 0.5);
        slab.lay(
            canvas,
            |across, v| {
                let dx = (across.abs() - PAD) * slab.half_at(v);
                let dy = (0.74 - v).max(v - 0.965) * height;
                cover(dx) * cover(dy) * 0.5
            },
            |x, y| paint.lit(ground, x, y, 1.0),
        );
    }
}

/// A flat thing on the floor seen from above its front edge: narrower at the back.
struct Slab {
    middle: f32,
    top: f32,
    bottom: f32,
    /// Half its width at the back and at the front.
    half: [f32; 2],
}

impl Slab {
    fn half_at(&self, v: f32) -> f32 {
        self.half[0] + (self.half[1] - self.half[0]) * v
    }

    /// `strength` is asked how much of it is there, by how far across (-1 to 1) and to the front (0 to 1) it is.
    fn lay(
        &self,
        canvas: &mut Canvas,
        strength: impl Fn(f32, f32) -> f32,
        color: impl Fn(f32, f32) -> Color,
    ) {
        let bounds = Rect {
            x0: self.middle - self.half[1],
            y0: self.top,
            x1: self.middle + self.half[1],
            y1: self.bottom,
        };
        let on = |x: f32, y: f32| {
            let v = (y - self.top) / (self.bottom - self.top);
            strength((x - self.middle) / self.half_at(v), v)
        };
        canvas.lay(bounds.grow(1.0), on, color);
    }

    /// The whole of it with round front corners. `color` gets the pixel and how far it is to the front.
    fn draw(&self, canvas: &mut Canvas, radius: f32, color: impl Fn(f32, f32, f32) -> Color) {
        let height = self.bottom - self.top;
        let on = |across: f32, v: f32| {
            let half = self.half_at(v);
            let below = (((v - 1.0) * height + radius) / radius).clamp(0.0, 1.0);
            let inset = radius * (1.0 - (1.0 - below * below).sqrt());
            cover(across.abs() * half - half + inset) * cover((-v).max(v - 1.0) * height)
        };
        self.lay(canvas, on, |x, y| color(x, y, (y - self.top) / height));
    }
}

struct Paint<'a> {
    material: &'a Material,
    light: &'a Light,
    awake: f32,
}

impl Paint<'_> {
    /// A part of a machine that is off is on its way into the page.
    fn asleep(&self, color: Color) -> Color {
        mix(color, self.material.page, 0.62 * (1.0 - self.awake))
    }

    fn case_color(&self, t: f32, silver: bool) -> Color {
        let [top, bottom] = self.material.case;
        let base = mix(top, bottom, t);
        let silver = if silver { self.material.silver } else { 0.0 };
        self.asleep(mix(base, self.material.edge.0, silver))
    }

    fn darker(&self, color: Color, much: f32) -> Color {
        mix(color, [0.0; 3], self.material.bezel * much)
    }

    fn lip(&self) -> Color {
        self.asleep(self.material.lip)
    }

    /// `color` with the light of the work on it.
    fn lit(&self, color: Color, x: f32, y: f32, much: f32) -> Color {
        let (light, level) = self.light.at(x, y);
        mix(color, light, (level * self.material.bezel * much).min(0.9))
    }

    /// A rounded part of a case: its gradient, its front below it, the light on its top edge.
    fn case(&self, canvas: &mut Canvas, rect: Rect, radius: f32, unit: f32, silver: bool) {
        let mut lip = rect;
        lip.y1 += (unit * 0.006).max(1.0);
        canvas.round(lip, radius, 1.0, |x, y| self.lit(self.lip(), x, y, 0.6));
        canvas.round(rect, radius, 1.0, |x, y| {
            let t = (y - rect.y0) / rect.height();
            self.lit(self.case_color(t, silver), x, y, 1.0)
        });
        // The light on the top edge ends in the corners.
        let (edge, strength) = self.material.edge;
        let line = (unit / 300.0).max(1.0);
        let strength = strength * (0.35 + 0.65 * self.awake);
        let top = Rect {
            y1: rect.y0 + radius + 2.0,
            ..rect.grow(1.0)
        };
        canvas.lay(
            top,
            |x, y| {
                let d = rect.distance(radius, x, y);
                let up = smooth((rect.y0 + radius - y) / radius.max(1.0) + 0.1);
                cover(d) * cover(-d - line) * up * strength
            },
            |_, _| edge,
        );
    }
}
