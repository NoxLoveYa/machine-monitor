//! The colours of the work. Every project has one of the warm hues; a failure is ember red, which no project has.

use std::collections::HashMap;

use super::Color;

pub const ALL: [Color; 8] = [
    [243.0, 169.0, 59.0],  // amber
    [236.0, 152.0, 120.0], // clay
    [228.0, 206.0, 98.0],  // straw
    [238.0, 130.0, 162.0], // rose
    [255.0, 140.0, 48.0],  // orange
    [214.0, 146.0, 208.0], // mauve
    [240.0, 196.0, 160.0], // sand
    [186.0, 190.0, 92.0],  // olive
];

/// The keys of a failure, and the light they give.
pub const FAILED: Color = [170.0, 40.0, 26.0];
pub const EMBER: Color = [226.0, 62.0, 34.0];
/// What waits: keys that are only just lit.
pub const WAITING: Color = [74.0, 66.0, 56.0];
/// What is over: no light.
pub const OVER: Color = [52.0, 48.0, 44.0];
/// Keys without light on a light card, and those of a job that waits there.
pub const PAPER: Color = [214.0, 208.0, 198.0];
pub const PAPER_WAITING: Color = [184.0, 174.0, 160.0];
/// A job of no project.
pub const NONE: Color = [222.0, 212.0, 196.0];

/// Which project has which hue. The name decides, so it is the same every day; two that meet go to the next free one,
/// and one that was given stays as long as the app runs.
#[derive(Debug, Default)]
pub struct Hues {
    given: HashMap<String, usize>,
}

impl Hues {
    /// Gives a hue to every project that has none.
    pub fn meet<'a>(&mut self, projects: impl Iterator<Item = &'a str>) {
        let mut new: Vec<&str> = projects.filter(|p| !self.given.contains_key(*p)).collect();
        new.sort_unstable();
        for project in new {
            let first = preferred(project);
            let used = |hue: usize| self.given.values().filter(|h| **h == hue).count();
            // The first with the fewest projects.
            let hue = (0..ALL.len())
                .map(|i| (first + i) % ALL.len())
                .min_by_key(|hue| used(*hue));
            self.given.insert(project.to_owned(), hue.unwrap_or(first));
        }
    }

    pub fn of(&self, project: &str) -> Color {
        if project.is_empty() {
            return NONE;
        }
        let hue = self.given.get(project).copied();
        ALL[hue.unwrap_or_else(|| preferred(project))]
    }
}

/// FNV-1a: the same on every run and every computer, unlike the hasher of a `HashMap`.
fn preferred(project: &str) -> usize {
    let hash = project.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3)
    });
    (hash >> 32) as usize % ALL.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_have_hues_of_their_own_that_stay() {
        let names = ["workspace", "atlas-web", "game-tools", "sample-app", "docs"];
        let mut hues = Hues::default();
        hues.meet(names.into_iter());
        let before = names.map(|n| hues.of(n));
        for (i, hue) in before.iter().enumerate() {
            assert!(!before[..i].contains(hue), "{}", names[i]);
        }
        hues.meet(["aaa", "zzz", "workspace"].into_iter());
        assert_eq!(names.map(|n| hues.of(n)), before);
        // Another day, another order of arrival.
        let mut again = Hues::default();
        again.meet(names.into_iter().rev());
        assert_eq!(names.map(|n| again.of(n)), before);
    }

    #[test]
    fn twenty_projects_share() {
        let names: Vec<String> = (0..20).map(|i| format!("p{i}")).collect();
        let mut hues = Hues::default();
        hues.meet(names.iter().map(String::as_str));
        for hue in ALL {
            let with = names.iter().filter(|n| hues.of(n) == hue).count();
            assert!((2..=3).contains(&with), "{with}");
        }
    }
}
