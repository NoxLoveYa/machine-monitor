//! Lines of the engine's stdout, with a bound on their length.

use std::io::{BufRead, Read};

/// Calls `line` for each `\n` terminated line (without `\r\n`) until the stream ends. A line longer than `max`
/// bytes is dropped whole, and so is an unfinished last one: the program ended in the middle of it.
pub(super) fn read_lines(mut from: impl BufRead, max: usize, mut line: impl FnMut(String)) {
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        // Room for the line and its `\r\n`.
        match (&mut from)
            .take(max as u64 + 2)
            .read_until(b'\n', &mut buffer)
        {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let finished = buffer.pop_if(|&mut b| b == b'\n').is_some();
        if finished {
            buffer.pop_if(|&mut b| b == b'\r');
        }
        if buffer.len() > max {
            log::warn!("dropped a line of more than {max} bytes from the engine");
            if !finished && from.skip_until(b'\n').is_err() {
                return;
            }
        } else if finished {
            line(String::from_utf8_lossy(&buffer).into_owned());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::BufReader;

    use super::*;

    fn lines(input: &[u8], max: usize) -> Vec<String> {
        let mut lines = Vec::new();
        // A small buffer, so lines span reads.
        read_lines(BufReader::with_capacity(3, input), max, |l| lines.push(l));
        lines
    }

    #[test]
    fn splits_lines_and_drops_an_unfinished_one() {
        assert_eq!(lines(b"a\r\nbb\n\nccc", 8), ["a", "bb", ""]);
    }

    #[test]
    fn a_long_line_is_dropped_and_the_next_one_read() {
        assert_eq!(
            lines(b"1234\n12345\nok\n123456789\nend\n", 4),
            ["1234", "ok", "end"]
        );
        assert_eq!(lines(b"1234\r\n123456\r\nx\n", 4), ["1234", "x"]);
        assert_eq!(lines(b"123456789", 4), [""; 0]);
    }

    #[test]
    fn bad_utf8_does_not_stop_the_reader() {
        assert_eq!(lines(b"\xff\nok\n", 8), ["\u{fffd}", "ok"]);
    }
}
