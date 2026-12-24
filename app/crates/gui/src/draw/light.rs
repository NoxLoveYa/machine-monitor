//! The light of the work: how strongly it reaches every point around it. It is worked out on a coarse grid and read
//! along a smooth curve; on the page it stays so weak that text over it can be read (`contrast`).

use super::{Color, contrast::Limit, material::Material, mix, smooth};

/// Mixed light goes grey fast: keep some of each colour.
const SATURATION: f32 = 1.3;

/// A point that shines.
#[derive(Debug, Clone, Copy)]
pub struct Source {
    pub x: f32,
    pub y: f32,
    pub color: Color,
    /// Its size and strength together.
    pub power: f32,
    /// How far it reaches: half of it is left there.
    pub reach: f32,
}

/// The light on a grid of nodes: its colour and how much of it there is, 0 to 1.
pub struct Light {
    step: f32,
    columns: usize,
    rows: usize,
    nodes: Vec<(Color, f32)>,
}

impl Light {
    pub fn new(width: usize, height: usize, step: f32, sources: &[Source]) -> Self {
        let columns = (width as f32 / step).ceil() as usize + 2;
        let rows = (height as f32 / step).ceil() as usize + 2;
        let nodes = (0..columns * rows).map(|i| {
            let (x, y) = ((i % columns) as f32 * step, (i / columns) as f32 * step);
            let mut sum = [0.0f32; 4];
            for s in sources {
                let (dx, dy) = ((x - s.x) / s.reach, (y - s.y) / s.reach);
                let far = 1.0 + dx * dx + dy * dy;
                let w = s.power / (far * far);
                for (sum, c) in sum.iter_mut().zip(s.color) {
                    *sum += w * c;
                }
                sum[3] += w;
            }
            let [r, g, b, all] = sum;
            if all <= 0.0 {
                return ([0.0; 3], 0.0);
            }
            let grey = (r + g + b) / 3.0;
            let vivid = [r, g, b].map(|v| (grey + (v - grey) * SATURATION).max(0.0));
            let strongest = vivid[0].max(vivid[1]).max(vivid[2]).max(0.001);
            (vivid.map(|v| v * 255.0 / strongest), 1.0 - (-all).exp())
        });
        Self {
            step,
            columns,
            rows,
            nodes: nodes.collect(),
        }
    }

    /// The colour of the light at a point and how much there is.
    pub fn at(&self, x: f32, y: f32) -> (Color, f32) {
        let (fx, fy) = ((x / self.step).max(0.0), (y / self.step).max(0.0));
        let i = (fx as usize).min(self.columns - 2);
        let j = (fy as usize).min(self.rows - 2);
        let (tx, ty) = (smooth(fx - i as f32), smooth(fy - j as f32));
        // The eye sees the kinks of a straight line between nodes; half of each is smooth and cheap.
        let (tx, ty) = ((tx + fx - i as f32) / 2.0, (ty + fy - j as f32) / 2.0);
        let node = |dx: usize, dy: usize| self.nodes[(j + dy) * self.columns + i + dx];
        let on =
            |a: (Color, f32), b: (Color, f32), t: f32| (mix(a.0, b.0, t), a.1 + (b.1 - a.1) * t);
        on(
            on(node(0, 0), node(1, 0), tx),
            on(node(0, 1), node(1, 1), tx),
            ty,
        )
    }

    /// What falls on the page, as a second light that text can stand on. It ends at the edges of the picture: at the
    /// sides over `side` pixels, above and below over `top` and `bottom`.
    pub fn on_page(
        &self,
        material: &Material,
        size: (f32, f32),
        [side, top, bottom]: [f32; 3],
    ) -> Self {
        // Soft text may stand anywhere on the stage.
        let limit = Limit::under(material.soft, material.page);
        let last = |v: f32| ((v / self.step).floor() - 1.0) * self.step;
        let (w, h) = (last(size.0), last(size.1));
        let part = |at: f32, room: f32| smooth(at / room.max(1.0));
        let nodes = self.nodes.iter().enumerate().map(|(i, (color, level))| {
            let x = (i % self.columns) as f32 * self.step;
            let y = (i / self.columns) as f32 * self.step;
            let left = part(x - self.step, side)
                * part(w - x, side)
                * part(y - self.step, top)
                * part(h - y, bottom);
            let kept = limit.level(material.page, *color, level * material.spill * left);
            (*color, kept)
        });
        Self {
            nodes: nodes.collect(),
            ..*self
        }
    }
}
