//! The acceptance tests of the resumable build: stop it at every phase
//! boundary and inside every phase, resume, and the file is the one an
//! uninterrupted build writes, byte for byte.
//!
//! The fixture has named graphs (the quad index), quoted triples, blank nodes,
//! labels (the label index), literals with words (the text index), a class
//! hierarchy (the schema), duplicates across chunks. Its chunk size and sort
//! runs are cut small so that every phase has many units. The core's output has
//! no build record, so the whole file is compared, not just its content hash
//! (the CLI's tests strip the record, which carries timings).

use std::path::{Path, PathBuf};

use crate::extbuild::{build_external, ExtBuildError, ExternalBuildOptions};
use crate::extbuild_resume::{InputSig, ResumeOptions, TEST_FAILPOINT};
use crate::ingest::RawQuad;

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
const SUBCLASS: &str = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";

fn fixture(n: usize) -> Vec<RawQuad> {
    let mut v: Vec<RawQuad> = Vec::new();
    let q = |s: String, p: &str, o: String, g: Option<String>| (s, p.to_string(), o, g);
    for i in 0..n {
        let s = format!("<http://ex/s{}>", i % (n / 6 + 1));
        v.push(q(
            s.clone(),
            &format!("<http://ex/p{}>", i % 9),
            match i % 6 {
                0 => format!("<http://ex/s{}>", (i + 5) % (n / 6 + 1)),
                1 => format!("\"plain value number {i} with words\""),
                2 => format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                3 => format!("\"lang {}\"@en", i % 31),
                4 => format!("_:b{}", i % 53),
                _ => format!(
                    "<< <http://ex/s{}> <http://ex/p1> <http://ex/o{}> >>",
                    i % 17,
                    i % 5
                ),
            },
            None,
        ));
        if i % 7 == 0 {
            v.push(q(
                s.clone(),
                LABEL,
                format!("\"Label of s{} variant {}\"", i % (n / 6 + 1), i % 3),
                None,
            ));
        }
        if i % 5 == 0 {
            v.push(q(
                s.clone(),
                RDF_TYPE,
                format!("<http://ex/C{}>", i % 4),
                None,
            ));
        }
        if i % 4 == 0 {
            // named graphs, a quoted triple and a blank node among them
            v.push(q(
                s.clone(),
                &format!("<http://ex/p{}>", i % 5),
                format!("\"in graph {i}\""),
                Some(format!("<http://ex/g{}>", i % 6)),
            ));
        }
        if i % 40 == 0 {
            // duplicates, far from their first copy
            v.push(v[i / 2].clone());
        }
    }
    for c in 1..4 {
        v.push(q(
            format!("<http://ex/C{c}>"),
            SUBCLASS,
            format!("<http://ex/C{}>", c - 1),
            None,
        ));
    }
    v
}

/// Small chunks, small sort runs: many units in every phase.
fn small_units() {
    crate::extbuild::TEST_SPLIT.with(|c| c.set(Some((24 * 1024, 1 << 13))));
    crate::extbuild::TEST_RUNS.with(|c| c.set(Some((700, 700))));
    crate::extbuild::TEST_MERGE_EVERY.with(|c| c.set(Some(120)));
    crate::extsort::TEST_RUN_BYTES.with(|c| c.set(Some(1 << 11)));
}

struct Fx {
    quads: Vec<RawQuad>,
    dir: PathBuf,
}

impl Fx {
    fn new(tag: &str, n: usize) -> Fx {
        let dir = std::env::temp_dir().join(format!("rete-resume-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Fx {
            quads: fixture(n),
            dir,
        }
    }

    fn out(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// Build `quads` into `out`. `resume`: `Some(true)` continues an
    /// interrupted build; `None` is a build that is not resumable at all.
    fn build(
        &self,
        quads: &[RawQuad],
        out: &Path,
        resume: Option<bool>,
        stop: Option<(&str, u64)>,
        mutate: impl FnOnce(&mut ExternalBuildOptions),
    ) -> Result<(), ExtBuildError> {
        small_units();
        TEST_FAILPOINT.with(|c| {
            *c.borrow_mut() = stop.map(|(n, at)| (n.to_string(), at, std::cell::Cell::new(0)))
        });
        let mut opts = ExternalBuildOptions {
            memory_budget: 0,
            tmp_dir: Some(self.dir.join("tmp")),
            label_index: true,
            schema: true,
            text_index: Some(Default::default()),
            resume: resume.map(|r| {
                let mut o = ResumeOptions::new(r);
                o.inputs = vec![InputSig {
                    path: "fixture".into(),
                    size: quads.len() as u64,
                    mtime_ns: Some(1),
                }];
                o
            }),
            ..Default::default()
        };
        mutate(&mut opts);
        let r = build_external(
            |visit| {
                for q in quads {
                    visit(q.clone())?;
                }
                Ok(())
            },
            out,
            opts,
        )
        .map(|_| ());
        TEST_FAILPOINT.with(|c| *c.borrow_mut() = None);
        r
    }

    fn spill_dirs(&self) -> Vec<PathBuf> {
        std::fs::read_dir(self.dir.join("tmp"))
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        p.file_name()
                            .is_some_and(|n| n.to_string_lossy().starts_with(".rete-extbuild"))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn content_hash(bytes: &[u8]) -> [u8; 16] {
    crate::header::Header::from_bytes(&bytes[..crate::header::HEADER_LEN])
        .unwrap()
        .content_hash
}

/// Every point the build can be stopped at: inside each phase's unit of work,
/// and just after each checkpoint (`after:<stage>`).
const POINTS: &[(&str, u64)] = &[
    ("in:chunk", 2),
    ("in:chunk", 5),
    ("after:chunking", 1),
    ("after:chunking", 3),
    ("after:chunked", 1),
    ("in:merge", 1),
    ("in:merge", 2),
    ("in:merge", 5),
    ("after:merge-part", 1),
    ("after:merge-part", 2),
    ("after:merge-part", 4),
    ("after:merged", 1),
    ("in:remap", 2),
    ("after:remapped", 1),
    ("in:text", 1),
    ("after:text-index", 1),
    ("in:perm", 2),
    ("in:perm", 9),
    ("after:permutations", 1),
    ("in:commit", 20),
    ("in:commit", 28),
    ("in:commit", 36),
    ("after:permutations", 2),
    ("after:permutations", 3),
    ("after:permutations", 4),
    ("after:permutations", 5),
    ("after:permutations", 6),
    ("in:quad", 1),
    ("after:quad-index", 1),
    ("in:labels", 1),
    ("after:label-schema", 1),
    ("after:card", 1),
    ("in:write", 1),
];

#[test]
fn a_build_stopped_anywhere_resumes_to_the_same_file() {
    let fx = Fx::new("matrix", 2400);
    // the reference: the build as it was, not resumable at all
    let plain = fx.out("plain.rete");
    fx.build(&fx.quads, &plain, None, None, |_| {}).unwrap();
    let want = std::fs::read(&plain).unwrap();
    // …and the resumable build, uninterrupted, is the same bytes
    let whole = fx.out("whole.rete");
    fx.build(&fx.quads, &whole, Some(false), None, |_| {})
        .unwrap();
    assert_eq!(
        std::fs::read(&whole).unwrap(),
        want,
        "checkpointing changed the output"
    );
    assert!(
        fx.spill_dirs().is_empty(),
        "a finished build leaves its spill"
    );
    // the fixture does what it claims
    let rete = crate::Rete::open(&want).unwrap();
    assert!(
        rete.header().text_index_len > 0,
        "no text index in the fixture"
    );
    assert!(
        rete.header().flags & crate::header::FLAG_HAS_QUADS != 0,
        "no named graphs in the fixture"
    );
    assert!(
        rete.header().flags & crate::header::FLAG_HAS_QUOTED_TRIPLES != 0,
        "no quoted triples in the fixture"
    );
    let _ = std::fs::remove_file(&whole);

    let mut failures = Vec::new();
    for &(point, at) in POINTS {
        let out = fx.out("out.rete");
        let _ = std::fs::remove_file(&out);
        let stopped = fx.build(&fx.quads, &out, Some(false), Some((point, at)), |_| {});
        match stopped {
            Err(ExtBuildError::Stopped(_)) => {}
            other => {
                failures.push(format!("{point}@{at}: did not stop: {other:?}"));
                let _ = std::fs::remove_dir_all(fx.dir.join("tmp"));
                continue;
            }
        }
        assert!(
            !out.exists(),
            "{point}@{at}: a stopped build wrote the output"
        );
        if fx.spill_dirs().len() != 1 {
            failures.push(format!("{point}@{at}: the spill was not kept"));
            let _ = std::fs::remove_dir_all(fx.dir.join("tmp"));
            continue;
        }
        if let Err(e) = fx.build(&fx.quads, &out, Some(true), None, |_| {}) {
            failures.push(format!("{point}@{at}: resume failed: {e}"));
            let _ = std::fs::remove_dir_all(fx.dir.join("tmp"));
            continue;
        }
        let got = std::fs::read(&out).unwrap();
        if got != want {
            failures.push(format!("{point}@{at}: the resumed file differs"));
        } else if content_hash(&got) != content_hash(&want) {
            failures.push(format!("{point}@{at}: content hash differs"));
        }
        if !fx.spill_dirs().is_empty() {
            failures.push(format!("{point}@{at}: the spill outlived the build"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn a_build_stopped_twice_resumes_twice() {
    let fx = Fx::new("twice", 1800);
    let plain = fx.out("plain.rete");
    fx.build(&fx.quads, &plain, None, None, |_| {}).unwrap();
    let want = std::fs::read(&plain).unwrap();
    let out = fx.out("out.rete");
    for (resume, stop) in [
        (false, ("after:chunking", 2)),
        (true, ("after:merged", 1)),
        (true, ("after:permutations", 2)),
        (true, ("in:write", 1)),
    ] {
        let r = fx.build(&fx.quads, &out, Some(resume), Some(stop), |_| {});
        assert!(
            matches!(r, Err(ExtBuildError::Stopped(_))),
            "{stop:?}: {r:?}"
        );
    }
    fx.build(&fx.quads, &out, Some(true), None, |_| {}).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), want);
    assert!(fx.spill_dirs().is_empty());
}

#[test]
fn a_plain_build_will_not_touch_an_interrupted_one() {
    let fx = Fx::new("plain", 900);
    let out = fx.out("out.rete");
    fx.build(
        &fx.quads,
        &out,
        Some(false),
        Some(("after:merged", 1)),
        |_| {},
    )
    .unwrap_err();
    let e = fx
        .build(&fx.quads, &out, Some(false), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(
        e.contains("--resume") && e.contains("--discard-spill"),
        "{e}"
    );
    assert_eq!(
        fx.spill_dirs().len(),
        1,
        "the refused build removed the spill"
    );
    // discarding it is explicit
    let d = crate::extbuild_resume::discard_spill(&fx.dir.join("tmp"), &out).unwrap();
    assert!(d.is_some());
    assert!(fx.spill_dirs().is_empty());
    fx.build(&fx.quads, &out, Some(false), None, |_| {})
        .unwrap();
}

#[test]
fn resume_with_nothing_to_resume_says_so() {
    let fx = Fx::new("nothing", 300);
    let out = fx.out("out.rete");
    let e = fx
        .build(&fx.quads, &out, Some(true), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(e.contains("nothing to resume"), "{e}");
    // a spill directory with no state (the build died before its first checkpoint)
    std::fs::create_dir_all(fx.dir.join("tmp")).unwrap();
    let dir = crate::extbuild_resume::spill_dir_for(&fx.dir.join("tmp"), &out);
    std::fs::create_dir_all(&dir).unwrap();
    let e = fx
        .build(&fx.quads, &out, Some(true), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(e.contains("nothing to resume"), "{e}");
}

#[test]
fn resume_refuses_what_is_not_the_same_build() {
    let fx = Fx::new("refuse", 900);
    let out = fx.out("out.rete");
    fx.build(
        &fx.quads,
        &out,
        Some(false),
        Some(("after:merged", 1)),
        |_| {},
    )
    .unwrap_err();
    // a changed option: the message names it, with both values
    let e = fx
        .build(&fx.quads, &out, Some(true), None, |o| o.label_index = false)
        .unwrap_err()
        .to_string();
    assert!(
        e.contains("option label-index differs") && e.contains("true") && e.contains("false"),
        "{e}"
    );
    let e = fx
        .build(&fx.quads, &out, Some(true), None, |o| {
            o.perms = crate::index::PermSet::CORE
        })
        .unwrap_err()
        .to_string();
    assert!(e.contains("option permutations differs"), "{e}");
    // a changed input
    let mut other = fx.quads.clone();
    other.pop();
    let e = fx
        .build(&other, &out, Some(true), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(e.contains("input 1 has changed"), "{e}");
    // a changed input that looks the same (size and time) is caught where the
    // statements are compared: mid-chunking
    let out2 = fx.out("out2.rete");
    fx.build(
        &fx.quads,
        &out2,
        Some(false),
        Some(("after:chunking", 2)),
        |_| {},
    )
    .unwrap_err();
    let mut edited = fx.quads.clone();
    edited[3].2 = "\"edited\"".into();
    let e = fx
        .build(&edited, &out2, Some(true), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(e.contains("not the one the interrupted build read"), "{e}");
    // none of the refusals touched the spill: the real build still resumes
    fx.build(&fx.quads, &out, Some(true), None, |_| {}).unwrap();
    fx.build(&fx.quads, &out2, Some(true), None, |_| {})
        .unwrap();
    assert!(!std::fs::read(&out).unwrap().is_empty());
}

#[test]
fn a_state_of_another_version_is_refused() {
    let fx = Fx::new("version", 600);
    let out = fx.out("out.rete");
    fx.build(
        &fx.quads,
        &out,
        Some(false),
        Some(("after:merged", 1)),
        |_| {},
    )
    .unwrap_err();
    let dir = fx.spill_dirs().remove(0);
    let path = dir.join("state.json");
    let text = std::fs::read_to_string(&path).unwrap();
    for newer in [2u32, 0] {
        let edited = text.replacen(
            "\"state_version\": 1",
            &format!("\"state_version\": {newer}"),
            1,
        );
        assert_ne!(edited, text);
        std::fs::write(&path, edited).unwrap();
        let e = fx
            .build(&fx.quads, &out, Some(true), None, |_| {})
            .unwrap_err()
            .to_string();
        assert!(e.contains(&format!("version {newer}")), "{e}");
    }
    std::fs::write(&path, text).unwrap();
    fx.build(&fx.quads, &out, Some(true), None, |_| {}).unwrap();
}

/// A damaged spill file is found before anything reads it.
#[test]
fn a_damaged_spill_file_is_detected_not_consumed() {
    for (tag, damage) in [("trunc", 0), ("flip", 1), ("gone", 2)] {
        let fx = Fx::new(tag, 900);
        let out = fx.out("out.rete");
        fx.build(
            &fx.quads,
            &out,
            Some(false),
            Some(("after:permutations", 2)),
            |_| {},
        )
        .unwrap_err();
        let dir = fx.spill_dirs().remove(0);
        // the largest file of the checkpoint, in keep/ (the working names are
        // links of the same files)
        let mut files: Vec<_> = std::fs::read_dir(dir.join("keep"))
            .unwrap()
            .flatten()
            .map(|e| (e.metadata().unwrap().len(), e.path()))
            .collect();
        files.sort();
        let (len, victim) = files.pop().unwrap();
        match damage {
            0 => {
                let f = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&victim)
                    .unwrap();
                f.set_len(len / 2).unwrap();
            }
            1 => {
                let mut b = std::fs::read(&victim).unwrap();
                let mid = b.len() / 2;
                b[mid] ^= 0xff;
                // `fs::write` would truncate the shared inode in place: that is
                // what damage looks like
                std::fs::write(&victim, b).unwrap();
            }
            _ => std::fs::remove_file(&victim).unwrap(),
        }
        let e = fx
            .build(&fx.quads, &out, Some(true), None, |_| {})
            .unwrap_err()
            .to_string();
        let name = victim.file_name().unwrap().to_string_lossy().into_owned();
        assert!(e.contains("damaged") && e.contains(&name), "{tag}: {e}");
        assert!(!out.exists());
    }
}

/// The dictionary merge checkpoints itself part-way: a build stopped inside
/// it, after the files have grown past the last checkpoint, goes on from that
/// checkpoint (not from the chunks), and a damaged byte of what the checkpoint
/// covers is refused with the file's name.
#[test]
fn the_dictionary_merge_resumes_part_way() {
    let fx = Fx::new("midmerge", 2400);
    let plain = fx.out("plain.rete");
    fx.build(&fx.quads, &plain, None, None, |_| {}).unwrap();
    let want = std::fs::read(&plain).unwrap();
    let out = fx.out("out.rete");
    fx.build(&fx.quads, &out, Some(false), Some(("in:merge", 6)), |_| {})
        .unwrap_err();
    let dir = fx.spill_dirs().remove(0);
    let state = std::fs::read_to_string(dir.join("state.json")).unwrap();
    assert!(
        state.contains("\"merge_part\": {") && state.contains("\"growing\": true"),
        "no merge checkpoint in the state"
    );
    let sig: serde_json::Value = serde_json::from_str(&state).unwrap();
    let grew = sig["files"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(_, v)| v["growing"].as_bool() == Some(true))
        .filter(|(n, v)| {
            std::fs::metadata(dir.join(n)).map(|m| m.len()).unwrap_or(0)
                > v["size"].as_u64().unwrap()
        })
        .count();
    assert!(grew > 0, "the merge did not run past its checkpoint");
    fx.build(&fx.quads, &out, Some(true), None, |_| {}).unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), want);
    assert!(fx.spill_dirs().is_empty());

    // a flipped byte inside what the checkpoint covers
    let out2 = fx.out("out2.rete");
    fx.build(
        &fx.quads,
        &out2,
        Some(false),
        Some(("after:merge-part", 3)),
        |_| {},
    )
    .unwrap_err();
    let dir = fx.spill_dirs().remove(0);
    let victim = dir.join("keep").join("g.shared.raw");
    let mut b = std::fs::read(&victim).unwrap();
    let mid = b.len() / 2;
    b[mid] ^= 0xff;
    std::fs::write(&victim, b).unwrap();
    let e = fx
        .build(&fx.quads, &out2, Some(true), None, |_| {})
        .unwrap_err()
        .to_string();
    assert!(e.contains("damaged") && e.contains("g.shared.raw"), "{e}");
}
/// Resuming with a different memory budget is allowed (the usual reason a
/// build stopped is that it ran out of memory) and gives the same file.
#[test]
fn a_resumed_build_may_change_its_memory_budget() {
    let fx = Fx::new("budget", 1200);
    let plain = fx.out("plain.rete");
    fx.build(&fx.quads, &plain, None, None, |_| {}).unwrap();
    let out = fx.out("out.rete");
    fx.build(
        &fx.quads,
        &out,
        Some(false),
        Some(("after:chunking", 2)),
        |o| o.memory_budget = 200 << 20,
    )
    .unwrap_err();
    fx.build(&fx.quads, &out, Some(true), None, |o| {
        o.memory_budget = 100 << 20
    })
    .unwrap();
    assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(&plain).unwrap());
}
