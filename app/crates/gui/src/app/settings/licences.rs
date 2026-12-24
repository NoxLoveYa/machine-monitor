//! The page Licences: a long text as lines, one row each.

/// Everything the app is built on, written by `licences/third-party.ps1`.
pub(super) const NOTICES: &str = include_str!("../../../licences/THIRD-PARTY.md");

/// Characters in a line. As many wide capitals as a licence has in a row fit the smallest window.
const LINE: usize = 88;

/// A line and whether it is the name of a work.
#[derive(Debug, PartialEq)]
pub(super) struct Line {
    pub text: String,
    pub heading: bool,
}

/// Reads the Markdown of the notices without its marks: a line that begins with "#"s and a space is the name of a
/// work, the fences around the licence texts go away. Lines longer than the page are broken at a space.
pub(super) fn lines(text: &str) -> Vec<Line> {
    text.lines()
        .filter(|line| !line.starts_with("```"))
        .flat_map(|line| {
            let (line, heading) = match line.trim_start_matches('#').strip_prefix(' ') {
                Some(name) if line.starts_with('#') => (name, true),
                _ => (line, false),
            };
            broken(plain(line).trim_end())
                .into_iter()
                .map(move |text| Line { text, heading })
        })
        .collect()
}

/// `[name](address)` as "name (address)", no backticks, no `**` of bold words.
fn plain(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(middle) = rest.find("](") {
        let link = rest[..middle]
            .rfind('[')
            .zip(rest[middle..].find(')').map(|end| middle + end));
        let Some((start, end)) = link else {
            out.push_str(&rest[..middle + 2]);
            rest = &rest[middle + 2..];
            continue;
        };
        let (name, address) = (&rest[start + 1..middle], &rest[middle + 2..end]);
        out.push_str(&rest[..start]);
        out.push_str(name);
        out.push_str(" (");
        out.push_str(address);
        out.push(')');
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out.retain(|c| c != '`');
    // A row of stars is the frame of a text, not bold.
    if !out.contains("***") {
        out = out.replace("**", "");
    }
    out
}

/// Every part keeps the indentation of the line, unless that leaves too little room.
fn broken(line: &str) -> Vec<String> {
    if line.chars().count() <= LINE {
        return vec![line.to_owned()];
    }
    let indent = &line[..line.len() - line.trim_start().len()];
    let indent = if indent.chars().count() < LINE / 2 {
        indent
    } else {
        ""
    };
    let margin = indent.chars().count();
    let mut parts = vec![indent.to_owned()];
    let mut length = margin;
    for word in line.split_whitespace() {
        let word_length = word.chars().count();
        if length > margin && length + 1 + word_length > LINE {
            parts.push(indent.to_owned());
            length = margin;
        }
        let last = parts.last_mut().expect("never empty");
        if length > margin {
            last.push(' ');
            length += 1;
        }
        last.push_str(word);
        length += word_length;
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str, heading: bool) -> Line {
        Line {
            text: text.into(),
            heading,
        }
    }

    #[test]
    fn a_text_becomes_lines_and_names() {
        assert_eq!(
            lines("# Third party\r\n### MIT\n\n```text\n    1. Indented  \n#hash\n```"),
            [
                line("Third party", true),
                line("MIT", true),
                line("", false),
                line("    1. Indented", false),
                line("#hash", false),
            ]
        );
        assert!(lines("").is_empty());
    }

    #[test]
    fn the_marks_of_markdown_are_not_read() {
        assert_eq!(
            plain("- [a 1.0](https://a.test/1), [`B`](https://b.test) and **Software** (`MIT`)"),
            "- a 1.0 (https://a.test/1), B (https://b.test) and Software (MIT)"
        );
        // Brackets that are no link and a frame of stars stay as they are.
        for text in ["x](y) [z] (w)", "[open](never", "****** [yyyy] ******"] {
            assert_eq!(plain(text), text);
        }
    }

    #[test]
    fn nothing_of_the_real_notices_shows_a_mark() {
        for line in lines(NOTICES) {
            let text = &line.text;
            assert!(
                !text.starts_with('#') && !text.contains('`') && !text.contains("]("),
                "{text}"
            );
        }
    }

    #[test]
    fn a_long_line_is_broken_at_a_space_and_keeps_every_word_and_its_indentation() {
        let long = "liability Ac ".repeat(40);
        for indent in ["", "      "] {
            let parts = lines(&format!("{indent}{long}"));
            assert!(parts.len() > 4);
            assert!(parts.iter().all(|l| l.text.chars().count() <= LINE));
            assert!(
                parts
                    .iter()
                    .all(|l| l.text.starts_with(&format!("{indent}l"))
                        || l.text.starts_with(&format!("{indent}A")))
            );
            let words: Vec<&str> = parts
                .iter()
                .flat_map(|l| l.text.split_whitespace())
                .collect();
            assert_eq!(words, long.split_whitespace().collect::<Vec<_>>());
        }
        // A word longer than a line stays whole: a web address.
        let address = "x".repeat(LINE + 5);
        assert_eq!(lines(&format!("see {address} there")).len(), 3);
    }
}
