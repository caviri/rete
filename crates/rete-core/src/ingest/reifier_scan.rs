//! Spotting the one ambiguous piece of RDF 1.2 Turtle/TriG: a `<< s p o >>`
//! read **without a version directive**.
//!
//! Under the default `rdf12` surface `<< s p o >>` is a reifier. A file written
//! for RDF-star means a quoted triple by the same bytes, and nothing says so:
//! the parse succeeds and the graph is a different one. RDF 1.2 added
//! `VERSION "1.2"` / `@version "1.2"` precisely so a document can declare what
//! it is, and `<<( s p o )>>` is RDF 1.2's alone. So the only input worth a
//! warning is the one that uses `<<` and declares nothing.
//!
//! The scan is a byte state machine that follows IRIs, string literals and
//! comments just far enough not to be fooled by a `<<` inside them. It reads
//! each byte once, as the parser reads it (see [`ScanRead`]), so a streamed
//! multi-GB input is not read a second time. It stops looking as soon as a
//! version directive turns up, which is normally the first line.

use std::io::Read;

/// What `rete` says when [`ReifierScan::notice`] is true. It ends without a
/// full stop: each caller finishes the sentence with its own spelling of the
/// opt-out (`--quoted-triple-syntax rdf-star`, `quoted_triple_syntax='rdf-star'`).
pub const RDF12_REIFIER_NOTICE: &str = "`<< s p o >>` was read as an RDF 1.2 reifier \
(`_:r rdf:reifies <<( s p o )>>`): the input has no `VERSION \"1.2\"` and no quoted-triple \
syntax was chosen. If it was written for RDF-star, where it is a quoted triple, read it as RDF-star";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum St {
    Normal,
    /// Saw one `<`.
    Lt,
    /// Saw `<<`.
    LtLt,
    Iri,
    Comment,
    /// Saw `n` opening quote characters (1 or 2).
    Quote(u8, u8),
    Short(u8, bool),
    /// `(quote, closing quotes seen, backslash pending)`.
    Long(u8, u8, bool),
}

/// Incremental scanner; feed it the input in any chunking.
#[derive(Clone, Debug)]
pub struct ReifierScan {
    st: St,
    ambiguous: bool,
    version: bool,
    prev_ws: bool,
    word: [u8; 8],
    word_len: u8,
    in_word: bool,
}

impl Default for ReifierScan {
    fn default() -> Self {
        Self::new()
    }
}

impl ReifierScan {
    /// A scan at the start of an input.
    pub fn new() -> Self {
        Self {
            st: St::Normal,
            ambiguous: false,
            version: false,
            prev_ws: true,
            word: [0; 8],
            word_len: 0,
            in_word: false,
        }
    }

    /// Whether the scan has seen enough: a version directive settles the
    /// question for good.
    pub fn done(&self) -> bool {
        self.version
    }

    /// `<< s p o >>` was used and no version directive was seen (so far).
    pub fn notice(&self) -> bool {
        self.ambiguous && !self.version
    }

    /// Scan the next chunk.
    pub fn feed(&mut self, bytes: &[u8]) {
        if self.version {
            return;
        }
        for &b in bytes {
            self.step(b);
            if self.version {
                return;
            }
        }
    }

    fn step(&mut self, b: u8) {
        // `reprocess` handles a byte that ends one state and starts the next.
        match self.st {
            St::Normal => self.normal(b),
            St::Lt => {
                if b == b'<' {
                    self.st = St::LtLt;
                } else {
                    self.st = St::Iri;
                    if b == b'>' {
                        self.st = St::Normal;
                    }
                }
            }
            St::LtLt => {
                self.st = St::Normal;
                if b != b'(' {
                    self.ambiguous = true;
                    self.normal(b);
                }
            }
            St::Iri => {
                if b == b'>' {
                    self.st = St::Normal;
                }
            }
            St::Comment => {
                if b == b'\n' {
                    self.st = St::Normal;
                }
            }
            St::Quote(q, n) => {
                if b == q {
                    if n == 2 {
                        self.st = St::Long(q, 0, false);
                    } else {
                        self.st = St::Quote(q, 2);
                    }
                } else if n == 1 {
                    self.st = St::Short(q, false);
                    self.short(q, false, b);
                } else {
                    // `""` followed by something else: an empty string.
                    self.st = St::Normal;
                    self.normal(b);
                }
            }
            St::Short(q, esc) => self.short(q, esc, b),
            St::Long(q, close, esc) => {
                if esc {
                    self.st = St::Long(q, 0, false);
                } else if b == b'\\' {
                    self.st = St::Long(q, 0, true);
                } else if b == q {
                    if close == 2 {
                        self.st = St::Normal;
                    } else {
                        self.st = St::Long(q, close + 1, false);
                    }
                } else {
                    self.st = St::Long(q, 0, false);
                }
            }
        }
        self.prev_ws = b.is_ascii_whitespace();
    }

    fn short(&mut self, q: u8, esc: bool, b: u8) {
        self.st = if esc {
            St::Short(q, false)
        } else if b == b'\\' {
            St::Short(q, true)
        } else if b == q || b == b'\n' {
            St::Normal
        } else {
            St::Short(q, false)
        };
    }

    fn normal(&mut self, b: u8) {
        if self.in_word {
            if b.is_ascii_alphabetic() && (self.word_len as usize) < self.word.len() {
                self.word[self.word_len as usize] = b.to_ascii_lowercase();
                self.word_len += 1;
                return;
            }
            self.in_word = false;
            let w = &self.word[..self.word_len as usize];
            // `VERSION "1.2"` / `@version "1.2" .` — a bare word, not the tail
            // of a prefixed name (`ex:version`), which `prev_ws` rules out.
            if (w == b"version" || w == b"@version")
                && (b.is_ascii_whitespace() || b == b'"' || b == b'\'')
            {
                self.version = true;
                return;
            }
        } else if self.prev_ws && (b.is_ascii_alphabetic() || b == b'@') {
            self.in_word = true;
            self.word[0] = b.to_ascii_lowercase();
            self.word_len = 1;
            return;
        }
        match b {
            b'<' => self.st = St::Lt,
            b'#' => self.st = St::Comment,
            b'"' | b'\'' => self.st = St::Quote(b, 1),
            _ => {}
        }
    }
}

/// Scan a whole in-memory input.
pub fn reifier_notice(text: &str) -> bool {
    let mut s = ReifierScan::new();
    s.feed(text.as_bytes());
    s.notice()
}

/// A `Read` that shows every byte to a [`ReifierScan`] on its way to the parser.
pub(super) struct ScanRead<'a, R> {
    pub(super) inner: R,
    pub(super) scan: &'a mut ReifierScan,
}

impl<R: Read> Read for ScanRead<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.scan.feed(&buf[..n]);
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_reifier_without_directive_is_noticed() {
        assert!(reifier_notice("<< <a> <b> <c> >> <p> <o> .\n"));
        assert!(reifier_notice("<s> <p> << <a> <b> <c> >> .\n"));
        assert!(reifier_notice("<s> <p> <<<a> <b> <c>>> .\n"));
    }

    #[test]
    fn directive_or_triple_term_or_nothing_is_quiet() {
        assert!(!reifier_notice(
            "VERSION \"1.2\"\n<< <a> <b> <c> >> <p> <o> .\n"
        ));
        assert!(!reifier_notice(
            "@version \"1.2\" .\n<< <a> <b> <c> >> <p> <o> .\n"
        ));
        assert!(!reifier_notice(
            "version '1.2'\n<< <a> <b> <c> >> <p> <o> .\n"
        ));
        // The directive may come after the first use; the notice is about the whole input.
        assert!(!reifier_notice(
            "<< <a> <b> <c> >> <p> <o> .\nVERSION \"1.2\"\n"
        ));
        assert!(!reifier_notice("<s> <p> <<( <a> <b> <c> )>> .\n"));
        assert!(!reifier_notice("<a> <b> <c> .\n"));
    }

    #[test]
    fn strings_comments_and_iris_do_not_count() {
        assert!(!reifier_notice("<s> <p> \"a << b\" .\n"));
        assert!(!reifier_notice("<s> <p> '''x\n<< y''' .\n"));
        assert!(!reifier_notice("<s> <p> \"\" . # << comment\n"));
        assert!(!reifier_notice("<s> <p> \"q \\\" << still string\" .\n"));
        // A prefixed name that ends in `version` is not the directive.
        assert!(reifier_notice(
            "@prefix ex: <http://ex/> .\nex:s ex:version \"1\" .\n<< <a> <b> <c> >> <p> <o> .\n"
        ));
    }

    #[test]
    fn chunking_does_not_change_the_answer() {
        let text = "@prefix ex: <http://ex/> .\nex:s ex:p << ex:a ex:b \"x << y\" >> .\n";
        for step in 1..text.len() {
            let mut s = ReifierScan::new();
            for c in text.as_bytes().chunks(step) {
                s.feed(c);
            }
            assert!(s.notice(), "chunk size {step}");
        }
    }
}
