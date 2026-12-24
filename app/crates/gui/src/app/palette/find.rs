//! The matcher of the palette: which letters of a text a search finds, and how well. Pure.

use std::{cmp::Reverse, collections::BTreeSet, ops::Range};

/// What a scattered token loses at most for the letters it skips.
const MOST_SKIPPED: i32 = 20;
/// What a token loses that is not in the title.
const BEHIND: i32 = 12;

/// How a text was found.
#[derive(Debug, PartialEq)]
pub(super) struct Hit {
    pub score: i32,
    /// The letters worth marking, in characters: runs of two and more, and starts of words. A lone letter in the middle
    /// of a word is noise.
    pub marks: Vec<Range<usize>>,
    /// Over how many words the letters of the most scattered token lie; 0 when every token is written out.
    spread: usize,
}

/// Lower case without its accent; always one character for one, so that places stay valid.
fn fold(c: char) -> char {
    let c = c.to_lowercase().next().unwrap_or(c);
    match c {
        'à'..='å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'č' => 'c',
        'è'..='ë' | 'ē' | 'ę' | 'ě' => 'e',
        'ì'..='ï' | 'ī' => 'i',
        'ñ' | 'ń' | 'ň' => 'n',
        'ò'..='ö' | 'ō' | 'ő' => 'o',
        'ù'..='ü' | 'ū' | 'ů' | 'ű' => 'u',
        'ý' | 'ÿ' => 'y',
        'ś' | 'š' => 's',
        'ź' | 'ż' | 'ž' => 'z',
        c => c,
    }
}

struct Text {
    letters: Vec<char>,
    /// So many of them are the title.
    title: usize,
    /// The word each letter is in.
    word: Vec<usize>,
}

impl Text {
    fn new(text: &str, title: usize) -> Self {
        let letters: Vec<char> = text.chars().map(fold).collect();
        let mut words = 0;
        let word = (0..letters.len()).map(|i| {
            words += usize::from(i > 0 && " /-_.:,".contains(letters[i - 1]));
            words
        });
        let word = word.collect();
        Self {
            letters,
            title,
            word,
        }
    }

    fn starts_word(&self, i: usize) -> bool {
        i == 0 || self.word[i] != self.word[i - 1]
    }

    /// The letters of `token` in their order, each at its first place from `from` on.
    fn scan(&self, token: &[char], mut from: usize) -> Option<Vec<usize>> {
        let mut places = Vec::with_capacity(token.len());
        for letter in token {
            let i = from + self.letters.get(from..)?.iter().position(|c| c == letter)?;
            places.push(i);
            from = i + 1;
        }
        Some(places)
    }

    fn score(&self, places: &[usize]) -> i32 {
        let letters = places.iter().map(|&i| {
            let start = if self.starts_word(i) { 8 } else { 0 };
            1 + start + if i == 0 { 5 } else { 0 }
        });
        let steps = places.windows(2).map(|w| w[1] - w[0] - 1);
        let runs = steps.clone().filter(|&skipped| skipped == 0).count() as i32;
        let skipped = steps.sum::<usize>().min(MOST_SKIPPED as usize) as i32;
        let behind = places.last().is_some_and(|&i| i >= self.title);
        letters.sum::<i32>() + 4 * runs - skipped - if behind { BEHIND } else { 0 }
    }

    /// It reads as the token written out: its letters follow each other and start a word (three and more are no accident
    /// anywhere), or each starts a word: "ct" for "cargo test". More than four initials are no abbreviation.
    fn is_written(&self, places: &[usize]) -> bool {
        let run = places.windows(2).all(|w| w[1] == w[0] + 1);
        let initials = places.len() <= 4 && places.iter().all(|&i| self.starts_word(i));
        run && (places.len() >= 3 || self.starts_word(places[0])) || initials
    }

    /// The best places for one token. Written out beats scattered at any score; of equals the first.
    fn best(&self, token: &[char]) -> Option<Vec<usize>> {
        let begins = (0..self.letters.len()).filter(|&i| self.letters[i] == token[0]);
        begins
            .filter_map(|i| self.scan(token, i))
            .min_by_key(|places| Reverse((self.is_written(places), self.score(places))))
    }
}

/// Every word of `search` in `text`, as it is written or as letters in their order. The first `title` letters of the text
/// are its title. An empty search finds nothing.
fn find(search: &str, text: &str, title: usize) -> Option<Hit> {
    let text = Text::new(text, title);
    let mut found = BTreeSet::new();
    let (mut score, mut spread) = (0, 0);
    for token in search.split_whitespace() {
        let token: Vec<char> = token.chars().map(fold).collect();
        let places = text.best(&token)?;
        score += text.score(&places);
        if !text.is_written(&places) {
            let words: BTreeSet<usize> = places.iter().map(|&i| text.word[i]).collect();
            spread = spread.max(words.len());
        }
        found.extend(places);
    }
    let mut marks: Vec<Range<usize>> = Vec::new();
    for i in found {
        match marks.last_mut() {
            Some(last) if last.end == i => last.end += 1,
            _ => marks.push(i..i + 1),
        }
    }
    if marks.is_empty() {
        return None;
    }
    marks.retain(|m| m.len() > 1 || text.starts_word(m.start));
    Some(Hit {
        score,
        marks,
        spread,
    })
}

/// Which of `texts` (with the length of their titles) the search finds, the best first: written out before scattered, then by score, then in their order.
/// Once one is written out, letters scattered over three words and more are an accident, and go.
pub(super) fn ranked<'a>(
    search: &str,
    texts: impl Iterator<Item = (&'a str, usize)>,
) -> Vec<(usize, Hit)> {
    let hits = texts
        .enumerate()
        .filter_map(|(i, (text, title))| Some((i, find(search, text, title)?)));
    let mut hits: Vec<(usize, Hit)> = hits.collect();
    let any_written = hits.iter().any(|(_, hit)| hit.spread == 0);
    hits.retain(|(_, hit)| !any_written || hit.spread < 3);
    hits.sort_by_key(|(_, hit)| (hit.spread > 0, Reverse(hit.score)));
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order<'a>(search: &str, texts: &[&'a str]) -> Vec<&'a str> {
        let ranked = ranked(
            search,
            texts.iter().map(|t| (*t, t.find(',').unwrap_or(t.len()))),
        );
        ranked.into_iter().map(|(i, _)| texts[i]).collect()
    }

    fn marked(search: &str, text: &str) -> Vec<String> {
        let hit = find(search, text, 99).expect("found");
        let letters: Vec<char> = text.chars().collect();
        let marks = hit.marks.into_iter();
        marks.map(|m| letters[m].iter().collect()).collect()
    }

    #[test]
    fn the_letters_that_matter_are_marked() {
        for (search, text, marks) in [
            ("cargo", "cargo test", vec!["cargo"]),
            ("ct", "cargo test", vec!["c", "t"]),
            ("TEST api", "cargo test api-server", vec!["test", "api"]),
            ("elan", "Élan vital", vec!["Élan"]),
            // The word that is written out, not the first letters that fit.
            ("test", "the last test", vec!["test"]),
            ("rgtst", "cargo test", vec!["rg", "t", "st"]),
        ] {
            assert_eq!(marked(search, text), marks, "{search}");
        }
        for (search, text) in [("tac", "cargo test"), ("cargo x", "cargo test"), (" ", "a")] {
            assert_eq!(find(search, text, 99), None, "{search}");
        }
    }

    #[test]
    fn the_best_match_is_first() {
        let texts = ["Projects", "scatter", "npm test", "cargo test", "ctags"];
        assert_eq!(
            order("ct", &texts),
            ["ctags", "cargo test", "Projects", "scatter"],
            "a start of a word, initials, then two letters that happen to touch"
        );
        // Equals stay in the order they came in.
        assert_eq!(order("test", &texts), ["npm test", "cargo test"]);
        // What is in the title comes before what only stands beside it.
        assert_eq!(
            order("api", &["cargo doc, api", "cargo test api, web"]),
            ["cargo test api, web", "cargo doc, api"]
        );
    }

    #[test]
    fn scattered_letters_go_when_the_word_is_there() {
        let texts = ["mark all alerts read now", "mac mini"];
        assert_eq!(order("mac", &["mark all cards"]), ["mark all cards"]);
        assert_eq!(order("mini", &texts), ["mac mini"]);
        assert_eq!(order("marn", &texts), ["mark all alerts read now"]);
        assert_eq!(order("card", &["cat or red", "card"]), ["card"]);
    }
}
