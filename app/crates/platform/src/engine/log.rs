//! The engine's stderr in a file that never passes its size: when full, it starts again.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
};

pub(super) struct CappedLog {
    /// `None` when the file can not be written: the output is then read and thrown away.
    file: Option<File>,
    length: u64,
    cap: u64,
}

impl CappedLog {
    pub fn open(path: &Path, cap: u64) -> Self {
        let open = || -> io::Result<(File, u64)> {
            if let Some(folder) = path.parent() {
                fs::create_dir_all(folder)?;
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)?;
            let length = file.seek(SeekFrom::End(0))?;
            Ok((file, length))
        };
        let (file, length) = match open() {
            Ok((file, length)) => (Some(file), length),
            Err(e) => {
                log::warn!("cannot write {}: {e}", path.display());
                (None, 0)
            }
        };
        Self { file, length, cap }
    }

    pub fn write(&mut self, bytes: &[u8]) {
        let Some(file) = &mut self.file else { return };
        let bytes = &bytes[bytes.len().saturating_sub(self.cap as usize)..];
        let mut write = || -> io::Result<()> {
            if self.length + bytes.len() as u64 > self.cap {
                file.set_len(0)?;
                file.rewind()?;
                self.length = 0;
            }
            file.write_all(bytes)?;
            self.length += bytes.len() as u64;
            Ok(())
        };
        if let Err(e) = write() {
            log::warn!("cannot write the engine log: {e}");
            self.file = None;
        }
    }

    /// Copies everything until the stream ends, and returns the last line that says something. The stream is
    /// drained even with no file, or the engine would stop on a full pipe.
    pub fn drain(&mut self, mut from: impl Read) -> String {
        let mut buffer = [0; 8 * 1024];
        let mut tail = Vec::new();
        loop {
            match from.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    self.write(&buffer[..count]);
                    tail.extend_from_slice(&buffer[..count]);
                    tail.drain(..tail.len().saturating_sub(TAIL));
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        last_line(&tail)
    }
}

/// As much of the output as is searched: Node prints the stack and the error's properties under its message.
const TAIL: usize = 8 * 1024;
/// As much of the line as is kept.
const LINE: usize = 500;

fn last_line(output: &[u8]) -> String {
    let text = String::from_utf8_lossy(output);
    let mut lines = text.lines().rev().filter(|line| !line.trim().is_empty());
    let mut line = lines.next().unwrap_or_default();
    // After an uncaught error Node's last line is its own version; the error's line is further up.
    if line.starts_with("Node.js v") {
        line = lines.find(|line| is_error(line)).unwrap_or(line);
    }
    line.trim().chars().take(LINE).collect()
}

/// `Error: ...`, `SyntaxError: ...`, `Error [ERR_MODULE_NOT_FOUND]: ...`, not indented.
fn is_error(line: &str) -> bool {
    let Some((head, _)) = line.split_once(':') else {
        return false;
    };
    let name = head.split_once(" [").map_or(head, |(name, _)| name);
    name.ends_with("Error") && name.bytes().all(|byte| byte.is_ascii_alphabetic())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_never_passes_its_cap_and_keeps_the_newest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub").join("engine.log");
        CappedLog::open(&path, 10).write(b"12345678");
        // A reopened log appends.
        let mut log = CappedLog::open(&path, 10);
        log.write(b"90");
        assert_eq!(fs::read(&path).unwrap(), b"1234567890");
        log.write(b"ab");
        assert_eq!(fs::read(&path).unwrap(), b"ab");
        log.write(b"0123456789xyz");
        assert_eq!(fs::read(&path).unwrap(), b"3456789xyz");
    }

    #[test]
    fn an_unwritable_log_still_drains() {
        let dir = tempfile::tempdir().unwrap();
        let mut source: &[u8] = &[1; 100_000];
        CappedLog::open(dir.path(), 10).drain(&mut source);
        assert!(source.is_empty());
    }

    #[test]
    fn the_last_line_that_says_something_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let mut log = CappedLog::open(&dir.path().join("engine.log"), 10_000);
        assert_eq!(log.drain(&b"first\nlast words\r\n\n  \n"[..]), "last words");
        assert_eq!(log.drain(&b""[..]), "");
        let long = [b'x'; 2000];
        assert_eq!(log.drain(&long[..]).len(), LINE);
    }

    #[test]
    fn a_crash_of_node_shows_its_error_and_not_the_version_under_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut log = CappedLog::open(&dir.path().join("engine.log"), 100_000);
        let stack = "    at moduleResolve (node:internal/modules/esm/resolve:854:10)\n".repeat(20);
        for error in [
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'engine.mjs'",
            "SyntaxError: Unexpected identifier 'x'",
            "Error: listen failed",
        ] {
            let output = format!(
                "node:internal/x:1\n    throw new Error(x);\n\n{error}\n{stack}  code: 'E'\n}}\n\nNode.js v22.0.0\n"
            );
            assert_eq!(log.drain(output.as_bytes()), error);
        }
        assert_eq!(
            log.drain(&b"killed\n\nNode.js v22.0.0\n"[..]),
            "Node.js v22.0.0"
        );
    }
}
