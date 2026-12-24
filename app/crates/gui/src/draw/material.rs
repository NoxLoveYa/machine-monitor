//! What the machines are made of, in both themes, and the page their light falls on. The page and text colours are the
//! ones of `kit/tokens.slint` (a test holds them together); the rest is led-setter's keyboard.

use super::Color;

#[derive(Debug, Clone, PartialEq)]
pub struct Material {
    /// The case, top and bottom of its gradient.
    pub case: [Color; 2],
    /// How much lighter the case of a Mac is.
    pub silver: f32,
    /// The front of the case, a strip under it.
    pub lip: Color,
    /// The light on the top edge of the case.
    pub edge: (Color, f32),
    /// A key on the deck of a laptop.
    pub key: Color,
    pub shadow: (Color, f32),
    /// How strongly the light of the work colours the page and the case.
    pub spill: f32,
    pub bezel: f32,
    pub page: Color,
    pub sheet: Color,
    pub ink: Color,
    pub soft: Color,
    /// What the light of the processor is made of, and its slot without light.
    pub load: Color,
    pub slot: Color,
}

const fn rgb(hex: u32) -> Color {
    [
        ((hex >> 16) & 255) as f32,
        ((hex >> 8) & 255) as f32,
        (hex & 255) as f32,
    ]
}

/// A screen without light. Screens are dark in both themes, so their text is the text of the dark theme.
pub const PLATE: Color = rgb(0x0f_0e_0d);

pub const DARK: Material = Material {
    case: [rgb(0x3d_3a_36), rgb(0x2a_28_25)],
    silver: 0.13,
    lip: rgb(0x1c_1a_18),
    edge: (rgb(0xff_fa_f0), 0.30),
    key: rgb(0x1f_1d_1b),
    shadow: (rgb(0x00_00_00), 0.42),
    spill: 0.74,
    bezel: 0.30,
    page: rgb(0x17_16_14),
    sheet: rgb(0x20_1e_1c),
    ink: rgb(0xf6_f3_ee),
    soft: rgb(0xbd_b7_af),
    load: rgb(0xff_ee_d6),
    slot: rgb(0x14_13_11),
};

pub const LIGHT: Material = Material {
    case: [rgb(0xff_ff_ff), rgb(0xe8_e4_de)],
    silver: 0.35,
    lip: rgb(0xc6_c0_b6),
    edge: (rgb(0xff_ff_ff), 1.0),
    key: rgb(0x8f_89_81),
    shadow: (rgb(0x46_3a_28), 0.32),
    spill: 0.42,
    bezel: 0.20,
    page: rgb(0xf1_ee_e9),
    sheet: rgb(0xfa_f8_f5),
    ink: rgb(0x1d_1b_19),
    soft: rgb(0x53_4d_46),
    load: rgb(0x3a_34_2d),
    slot: rgb(0xcf_c9_bf),
};

impl Material {
    pub fn of(dark: bool) -> &'static Self {
        if dark { &DARK } else { &LIGHT }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `out property <color> name: root.dark ? #dark : #light;` of `tokens.slint`.
    fn token(name: &str) -> [Color; 2] {
        let source = include_str!("../../kit/tokens.slint");
        let line = source
            .lines()
            .find(|l| l.contains(&format!("<color> {name}:")))
            .unwrap_or_else(|| panic!("no token {name}"));
        let mut hex = line.split('#').skip(1).map(|part| {
            let digits = part.get(..6).expect("six hex digits");
            rgb(u32::from_str_radix(digits, 16).expect("a colour"))
        });
        [hex.next().unwrap(), hex.next().unwrap()]
    }

    #[test]
    fn the_page_and_text_colours_are_the_tokens() {
        for (name, dark, light) in [
            ("page", DARK.page, LIGHT.page),
            ("sheet", DARK.sheet, LIGHT.sheet),
            ("ink", DARK.ink, LIGHT.ink),
            ("soft", DARK.soft, LIGHT.soft),
        ] {
            assert_eq!(token(name), [dark, light], "{name}");
        }
    }
}
