//! `rete build --memory-budget-mb … --resume`: a build stopped anywhere
//! continues from its last checkpoint and writes the file an uninterrupted
//! build writes.
//!
//! What is compared: the whole file, byte for byte, with the **build record
//! stripped** (`attach_build_info(image, &[])`), and its content hash. The
//! record carries when the build ran, how long each phase took, its peak RSS
//! and the spill counters; a resumed build's differ by nature (the suite's other
//! determinism tests strip it the same way). Everything else, the dictionary,
//! every index, the text, quad, label and schema sections, the card, is
//! compared as bytes.
//!
//! The chunks and the sort runs are cut small through the build's test knobs
//! (`RETE_TEST_CHUNK_BYTES`, `RETE_TEST_RUN_ROWS`), and the build is stopped at
//! a named point with `RETE_TEST_FAILPOINT` (see `extbuild_resume::failpoint`).

mod common;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Output;

use common::rete;

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";

/// Two inputs, one gzipped: labels, text, types, blank nodes, a quoted triple
/// term, duplicates, and named graphs.
fn write_inputs(dir: &Path) -> Vec<PathBuf> {
    let mut a = String::new();
    let mut b = String::new();
    for i in 0..2400 {
        let s = format!("<http://ex/s{}>", i % 120);
        let target = if i % 2 == 0 { &mut a } else { &mut b };
        target.push_str(&format!(
            "{s} <http://ex/p{}> {} .\n",
            i % 9,
            match i % 6 {
                0 => format!("<http://ex/s{}>", (i + 5) % 120),
                1 => format!("\"plain value number {i} with words\""),
                2 => format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                3 => format!("\"lang {}\"@en", i % 31),
                4 => format!("_:b{}", i % 53),
                _ => format!(
                    "<<( <http://ex/s{}> <http://ex/p1> <http://ex/o{}> )>>",
                    i % 17,
                    i % 5
                ),
            }
        ));
        if i % 7 == 0 {
            target.push_str(&format!(
                "{s} {LABEL} \"Label of {s} variant {}\" .\n",
                i % 3
            ));
        }
        if i % 5 == 0 {
            target.push_str(&format!("{s} {RDF_TYPE} <http://ex/C{}> .\n", i % 4));
        }
        if i % 2 == 0 {
            target.push_str(&format!(
                "{s} <http://ex/p{}> \"in graph {i}\" <http://ex/g{}> .\n",
                i % 5,
                i % 6
            ));
        }
        if i % 40 == 0 {
            target.push_str(&format!("{s} <http://ex/dup> <http://ex/o> .\n"));
            target.push_str(&format!("{s} <http://ex/dup> <http://ex/o> .\n"));
        }
    }
    let first = dir.join("a.nq");
    std::fs::write(&first, a).unwrap();
    let second = dir.join("b.nq.gz");
    let mut gz = flate2::write::GzEncoder::new(
        std::fs::File::create(&second).unwrap(),
        flate2::Compression::fast(),
    );
    gz.write_all(b.as_bytes()).unwrap();
    gz.finish().unwrap();
    vec![first, second]
}

struct Case {
    dir: tempfile::TempDir,
    inputs: Vec<PathBuf>,
    chunk_bytes: u64,
}

impl Case {
    fn new() -> Case {
        Case::with(write_inputs)
    }

    fn with(write: fn(&Path) -> Vec<PathBuf>) -> Case {
        let dir = tempfile::tempdir().unwrap();
        let inputs = write(dir.path());
        std::fs::create_dir(dir.path().join("tmp")).unwrap();
        Case {
            dir,
            inputs,
            chunk_bytes: 6000,
        }
    }

    fn out(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn args(&self, out: &Path, extra: &[&str]) -> Vec<String> {
        let mut a: Vec<String> = vec!["build".into()];
        a.extend(self.inputs.iter().map(|p| p.to_string_lossy().into_owned()));
        a.extend(
            [
                "-o",
                &out.to_string_lossy(),
                "--memory-budget-mb",
                "64",
                "--tmp-dir",
                &self.dir.path().join("tmp").to_string_lossy(),
                "--label-index",
                "--text-index",
            ]
            .map(String::from),
        );
        a.extend(extra.iter().map(|s| s.to_string()));
        a
    }

    /// Run `rete` with the small-chunk knobs and, maybe, a failpoint.
    fn run(&self, out: &Path, extra: &[&str], failpoint: Option<&str>) -> Output {
        let mut c = rete();
        c.args(self.args(out, extra))
            .env("RETE_TEST_CHUNK_BYTES", self.chunk_bytes.to_string())
            .env("RETE_TEST_RUN_ROWS", "500")
            .env("RETE_TEST_MERGE_EVERY", "150");
        match failpoint {
            Some(f) => c.env("RETE_TEST_FAILPOINT", f),
            None => c.env_remove("RETE_TEST_FAILPOINT"),
        };
        c.output().unwrap()
    }

    fn spills(&self) -> Vec<PathBuf> {
        std::fs::read_dir(self.dir.path().join("tmp"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .collect()
    }
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

fn stripped(path: &Path) -> Vec<u8> {
    rete_core::attach_build_info(&std::fs::read(path).unwrap(), &[]).unwrap()
}

fn content_hash(bytes: &[u8]) -> [u8; 16] {
    rete_core::Rete::open(bytes).unwrap().header().content_hash
}

/// The points the matrix stops at: inside each phase's unit of work, and just
/// after each checkpoint.
const POINTS: &[&str] = &[
    "in:chunk@3",
    "after:chunking@1",
    "after:chunking@4",
    "after:chunked",
    "in:merge@1",
    "in:merge@4",
    "after:merge-part@1",
    "after:merge-part@3",
    "after:merged",
    "in:remap@2",
    "after:remapped",
    "in:text",
    "after:text-index",
    "in:perm@3",
    "after:permutations@1",
    "after:permutations@3",
    "after:permutations@6",
    "in:quad",
    "after:quad-index",
    "in:labels",
    "after:label-schema",
    "after:card",
    "in:write",
];

#[test]
fn a_build_stopped_anywhere_resumes_to_the_same_file() {
    let case = Case::new();
    // the reference: no checkpoints at all, the build as it was
    let reference = case.out("reference.rete");
    let o = case.run(
        &reference,
        &["--no-checkpoint", "--card", "--title", "T"],
        None,
    );
    assert!(o.status.success(), "{}", stderr(&o));
    let want = stripped(&reference);
    assert!(
        stderr(&o).matches("chunk(s)").count() > 0
            && stderr(&o)
                .lines()
                .any(|l| l.contains(" chunk(s), ") && !l.contains(" 1 chunk(s)")),
        "the knobs did not cut the input into chunks: {}",
        stderr(&o)
    );
    // checkpointing, uninterrupted: the same bytes, and nothing left behind
    let whole = case.out("whole.rete");
    let o = case.run(&whole, &["--card", "--title", "T"], None);
    assert!(o.status.success(), "{}", stderr(&o));
    assert_eq!(stripped(&whole), want, "checkpoints changed the output");
    assert!(
        case.spills().is_empty(),
        "a finished build left {:?}",
        case.spills()
    );

    let mut failures = Vec::new();
    for point in POINTS {
        let out = case.out("out.rete");
        let _ = std::fs::remove_file(&out);
        let stopped = case.run(&out, &["--card", "--title", "T"], Some(point));
        if stopped.status.code() != Some(75) {
            failures.push(format!(
                "{point}: exit {:?}, wanted 75\n{}",
                stopped.status.code(),
                stderr(&stopped)
            ));
            let _ = std::fs::remove_dir_all(case.dir.path().join("tmp"));
            std::fs::create_dir(case.dir.path().join("tmp")).unwrap();
            continue;
        }
        let err = stderr(&stopped);
        if !err.contains("resume with: rete build") || !err.contains("--resume") {
            failures.push(format!("{point}: no resume command in\n{err}"));
        }
        if out.exists() || case.spills().len() != 1 {
            failures.push(format!(
                "{point}: output or spill wrong: {:?}",
                case.spills()
            ));
        }
        let resumed = case.run(&out, &["--card", "--title", "T", "--resume"], None);
        if !resumed.status.success() {
            failures.push(format!("{point}: resume failed\n{}", stderr(&resumed)));
        } else {
            let got = stripped(&out);
            if got != want {
                failures.push(format!("{point}: the resumed file differs"));
            } else if content_hash(&got) != content_hash(&want) {
                failures.push(format!("{point}: content hash differs"));
            }
        }
        if !case.spills().is_empty() {
            failures.push(format!(
                "{point}: spill outlived the build: {:?}",
                case.spills()
            ));
            let _ = std::fs::remove_dir_all(case.dir.path().join("tmp"));
            std::fs::create_dir(case.dir.path().join("tmp")).unwrap();
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Files as `xsd:base64Binary` literals of 17 KiB and more: nine contents,
/// each several times, between ordinary triples. With `--blobs` they go into
/// the blob section (`rete_core::blob`).
fn write_blob_inputs(dir: &Path) -> Vec<PathBuf> {
    let mut s = String::new();
    for i in 0..40usize {
        let k = i % 9;
        let bytes: Vec<u8> = [0xFF, 0xD8, 0xFF]
            .into_iter()
            .chain((0..17_000 + k * 1500).map(|j| ((j * 31 + k * 7) % 251) as u8))
            .collect();
        let mut lex = String::new();
        rete_core::blob::b64_encode_into(&bytes, &mut lex);
        s.push_str(&format!(
            "<http://ex/f{i}> <http://ex/data> \"{lex}\"^^<http://www.w3.org/2001/XMLSchema#base64Binary> .\n\
             <http://ex/f{i}> {LABEL} \"file {i}\" .\n\
             <http://ex/f{i}> <http://ex/n> \"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n"
        ));
    }
    let path = dir.join("files.nt");
    std::fs::write(&path, s).unwrap();
    vec![path]
}

#[test]
fn a_build_with_stored_files_resumes_to_the_same_file() {
    let mut case = Case::with(write_blob_inputs);
    // The compact byte-arena chunker holds all 120 blob-rewritten triples in
    // ~5.3 KiB, so cut at 1,000 B to exercise multi-chunk checkpoints.
    case.chunk_bytes = 1000;
    let reference = case.out("reference.rete");
    let o = case.run(&reference, &["--no-checkpoint", "--blobs"], None);
    assert!(o.status.success(), "{}", stderr(&o));
    let want = stripped(&reference);
    let rete = rete_core::Rete::open(&want).unwrap();
    let blob = rete
        .v06()
        .and_then(|v| v.section(rete_core::v06::kind::BLOB_DATA))
        .expect("a blob section");
    // nine contents, each stored once
    let one: u64 = (0..9).map(|k| 17_003 + k * 1500).sum();
    assert_eq!(blob.len, one, "{}", stderr(&o));
    let mut failures = Vec::new();
    for point in [
        "in:chunk@2",
        "after:chunking@1",
        "after:chunking@3",
        "after:chunked",
        "after:merged",
        "in:write",
    ] {
        let out = case.out("out.rete");
        let _ = std::fs::remove_file(&out);
        let stopped = case.run(&out, &["--blobs"], Some(point));
        if stopped.status.code() != Some(75) {
            failures.push(format!(
                "{point}: exit {:?}\n{}",
                stopped.status.code(),
                stderr(&stopped)
            ));
            let _ = std::fs::remove_dir_all(case.dir.path().join("tmp"));
            std::fs::create_dir(case.dir.path().join("tmp")).unwrap();
            continue;
        }
        let resumed = case.run(&out, &["--resume", "--blobs"], None);
        if !resumed.status.success() {
            failures.push(format!("{point}: resume failed\n{}", stderr(&resumed)));
        } else if stripped(&out) != want {
            failures.push(format!("{point}: the resumed file differs"));
        }
        if !case.spills().is_empty() {
            failures.push(format!("{point}: spill outlived the build"));
            let _ = std::fs::remove_dir_all(case.dir.path().join("tmp"));
            std::fs::create_dir(case.dir.path().join("tmp")).unwrap();
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn stopped_twice_and_resumed_twice() {
    let case = Case::new();
    let reference = case.out("reference.rete");
    assert!(case
        .run(&reference, &["--no-checkpoint"], None)
        .status
        .success());
    let out = case.out("out.rete");
    let first = case.run(&out, &[], Some("after:chunking@3"));
    assert_eq!(first.status.code(), Some(75), "{}", stderr(&first));
    let second = case.run(&out, &["--resume"], Some("after:permutations@2"));
    assert_eq!(second.status.code(), Some(75), "{}", stderr(&second));
    assert!(stderr(&second).contains("resuming from the chunking checkpoint"));
    let third = case.run(&out, &["--resume"], None);
    assert!(third.status.success(), "{}", stderr(&third));
    assert!(stderr(&third).contains("resuming from the permutations checkpoint"));
    assert_eq!(stripped(&out), stripped(&reference));
    assert!(case.spills().is_empty());
}

#[test]
fn refusals_name_what_differs() {
    let case = Case::new();
    let out = case.out("out.rete");
    let s = case.run(&out, &[], Some("after:merged"));
    assert_eq!(s.status.code(), Some(75), "{}", stderr(&s));

    // a plain build beside the spill neither reuses nor deletes it
    let plain = case.run(&out, &[], None);
    assert_eq!(plain.status.code(), Some(1));
    let e = stderr(&plain);
    assert!(
        e.contains("--resume") && e.contains("--discard-spill"),
        "{e}"
    );
    assert_eq!(
        case.spills().len(),
        1,
        "the refused build removed the spill"
    );

    // a changed option
    let o = {
        let mut c = rete();
        let mut args = case.args(&out, &["--resume"]);
        args.retain(|a| a != "--label-index");
        c.args(args);
        c.output().unwrap()
    };
    assert_eq!(o.status.code(), Some(1));
    let e = stderr(&o);
    assert!(
        e.contains("option label-index differs") && e.contains("true") && e.contains("false"),
        "{e}"
    );
    let o = case.run(&out, &["--resume", "--permutations", "3"], None);
    assert!(
        stderr(&o).contains("option permutations differs"),
        "{}",
        stderr(&o)
    );
    let o = case.run(&out, &["--resume", "--strict"], None);
    assert!(
        stderr(&o).contains("option strict differs"),
        "{}",
        stderr(&o)
    );

    // a changed input
    let mut text = std::fs::read_to_string(&case.inputs[0]).unwrap();
    text.push_str("<http://ex/new> <http://ex/p> <http://ex/o> .\n");
    std::fs::write(&case.inputs[0], text).unwrap();
    let o = case.run(&out, &["--resume"], None);
    assert_eq!(o.status.code(), Some(1));
    assert!(stderr(&o).contains("input 1 has changed"), "{}", stderr(&o));
    assert_eq!(case.spills().len(), 1);

    // --resume with nothing to resume
    let other = case.out("other.rete");
    let o = case.run(&other, &["--resume"], None);
    assert_eq!(o.status.code(), Some(1));
    assert!(stderr(&o).contains("nothing to resume"), "{}", stderr(&o));

    // --discard-spill deletes it, and the build then runs
    let o = case.run(&out, &["--discard-spill"], None);
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(stderr(&o).contains("discarded the spill"));
    assert!(out.exists());
    assert!(case.spills().is_empty());
}

#[test]
fn the_flags_exclude_each_other() {
    let case = Case::new();
    let out = case.out("out.rete");
    for extra in [
        &["--resume", "--discard-spill"][..],
        &["--resume", "--no-checkpoint"][..],
        &["--discard-spill", "--no-checkpoint"][..],
    ] {
        let o = case.run(&out, extra, None);
        assert_eq!(o.status.code(), Some(2), "{extra:?}: {}", stderr(&o));
    }
    // they are about the memory-bounded build
    let o = rete()
        .args(["build"])
        .arg(&case.inputs[0])
        .arg("-o")
        .arg(&out)
        .arg("--resume")
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(2));
}

#[test]
fn a_damaged_spill_is_refused_with_the_file_named() {
    let case = Case::new();
    let out = case.out("out.rete");
    let s = case.run(&out, &[], Some("after:permutations@2"));
    assert_eq!(s.status.code(), Some(75), "{}", stderr(&s));
    let spill = case.spills().remove(0);
    let mut files: Vec<_> = std::fs::read_dir(spill.join("keep"))
        .unwrap()
        .flatten()
        .map(|e| (e.metadata().unwrap().len(), e.path()))
        .collect();
    files.sort();
    let (len, victim) = files.pop().unwrap();
    let f = std::fs::OpenOptions::new()
        .write(true)
        .open(&victim)
        .unwrap();
    f.set_len(len / 2).unwrap();
    drop(f);
    let o = case.run(&out, &["--resume"], None);
    assert_eq!(o.status.code(), Some(1), "{}", stderr(&o));
    let e = stderr(&o);
    assert!(
        e.contains("damaged") && e.contains(&*victim.file_name().unwrap().to_string_lossy()),
        "{e}"
    );
    assert!(!out.exists());
}

/// A resumed build may change `--memory-budget-mb`: running out of memory is
/// the usual reason a build stopped.
#[test]
fn a_resumed_build_may_use_another_budget() {
    let case = Case::new();
    let reference = case.out("reference.rete");
    assert!(case
        .run(&reference, &["--no-checkpoint"], None)
        .status
        .success());
    let out = case.out("out.rete");
    let s = case.run(&out, &[], Some("after:merged"));
    assert_eq!(s.status.code(), Some(75));
    let mut c = rete();
    let mut args = case.args(&out, &["--resume"]);
    let at = args.iter().position(|a| a == "64").unwrap();
    args[at] = "96".into();
    let o = c
        .args(args)
        .env("RETE_TEST_CHUNK_BYTES", "6000")
        .env("RETE_TEST_RUN_ROWS", "500")
        .env("RETE_TEST_MERGE_EVERY", "150")
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(
        stderr(&o).contains("memory budget is 96 MiB now, it was 64 MiB"),
        "{}",
        stderr(&o)
            .lines()
            .filter(|l| l.contains("budget") || l.contains("resum"))
            .collect::<Vec<_>>()
            .join(
                "
"
            )
    );
    assert_eq!(stripped(&out), stripped(&reference));
}

/// `docker stop` is a pause: SIGTERM stops the build, exits with the
/// documented code and prints the command that resumes it.
#[cfg(unix)]
#[test]
fn sigterm_pauses_the_build_and_resume_finishes_it() {
    use std::io::BufRead;
    use std::process::{Command, Stdio};
    let case = Case::new();
    let reference = case.out("reference.rete");
    assert!(case
        .run(&reference, &["--no-checkpoint"], None)
        .status
        .success());
    for (signal, point) in [
        ("TERM", "after:chunking@2:sleep"),
        ("INT", "in:perm@2:sleep"),
    ] {
        let out = case.out("out.rete");
        let _ = std::fs::remove_file(&out);
        let mut child = Command::new(env!("CARGO_BIN_EXE_rete"))
            .args(case.args(&out, &[]))
            .env("RETE_TEST_CHUNK_BYTES", "6000")
            .env("RETE_TEST_RUN_ROWS", "500")
            .env("RETE_TEST_MERGE_EVERY", "150")
            .env("RETE_TEST_FAILPOINT", point)
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut err = std::io::BufReader::new(child.stderr.take().unwrap());
        let mut seen = String::new();
        let mut line = String::new();
        // wait until the build is parked at the failpoint, with a checkpoint on disk
        loop {
            line.clear();
            if err.read_line(&mut line).unwrap() == 0 {
                panic!("the build ended before the failpoint:\n{seen}");
            }
            seen.push_str(&line);
            if line.contains("failpoint") && line.contains("reached") {
                break;
            }
        }
        let k = Command::new("kill")
            .args([&format!("-{signal}"), &child.id().to_string()])
            .status()
            .unwrap();
        assert!(k.success());
        let mut rest = String::new();
        for l in err.lines() {
            rest.push_str(&l.unwrap());
            rest.push('\n');
        }
        let status = child.wait().unwrap();
        assert_eq!(status.code(), Some(75), "SIG{signal}: {rest}");
        assert!(rest.contains("Resume with: rete build"), "{rest}");
        assert!(rest.contains("--resume"), "{rest}");
        let resumed = case.run(&out, &["--resume"], None);
        assert!(resumed.status.success(), "{}", stderr(&resumed));
        assert_eq!(
            stripped(&out),
            stripped(&reference),
            "SIG{signal} at {point}"
        );
        assert!(case.spills().is_empty());
    }
}

#[test]
fn checkpoints_do_not_change_the_default_output() {
    // the default build, with and without checkpoints, from a single chunk
    // (no knobs): the same bytes
    let case = Case::new();
    let a = case.out("a.rete");
    let b = case.out("b.rete");
    for (out, extra) in [(&a, &["--no-checkpoint"][..]), (&b, &[][..])] {
        let o = rete().args(case.args(out, extra)).output().unwrap();
        assert!(o.status.success(), "{}", stderr(&o));
    }
    assert_eq!(stripped(&a), stripped(&b));
    assert!(case.spills().is_empty());
}

/// The build record carries each phase's own peak RSS, not only the card's.
#[cfg(target_os = "linux")]
#[test]
fn the_record_has_a_peak_rss_for_every_phase() {
    let case = Case::new();
    let out = case.out("rec.rete");
    let o = case.run(&out, &[], None);
    assert!(o.status.success(), "{}", stderr(&o));
    let text = rete().arg("card").arg(&out).output().unwrap();
    let text = String::from_utf8_lossy(&text.stdout).into_owned();
    let phases: Vec<&str> = text
        .lines()
        .skip_while(|l| !l.trim_start().starts_with("phases"))
        .take(4)
        .collect();
    let joined = phases.join(" ");
    for p in ["parse+chunk", "dictionary", "index_permutations"] {
        let at = joined
            .find(p)
            .unwrap_or_else(|| panic!("no {p} in {joined}"));
        let rest = &joined[at..];
        let end = rest.find(" · ").unwrap_or(rest.len());
        assert!(rest[..end].contains("(peak "), "{p} has no peak: {joined}");
    }
}
