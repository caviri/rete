//! The 0x09 shape order is opt-in: a build without the switch writes the same
//! bytes as before it existed. The hashes below were taken from the parent
//! commit (9a4f13b9, before the shape order) with this same file.

use rete_core::ingest::{assemble_dataset_opts, AssembleOptions, GraphLayout, RawQuad};
use rete_core::v06::write::{convert_image, WriteOpts};

const TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn dataset() -> Vec<RawQuad> {
    let mut q: Vec<RawQuad> = Vec::new();
    for i in 0..3000u32 {
        let s = if i % 97 == 0 {
            format!("_:b{i}")
        } else {
            iri(&format!("s/{i:05}"))
        };
        let g = match i % 5 {
            0 => Some(iri("g/one")),
            1 => Some(iri("g/two")),
            _ => None,
        };
        q.push((
            s.clone(),
            TYPE.into(),
            iri(&format!("C{}", i % 7)),
            g.clone(),
        ));
        q.push((
            s.clone(),
            iri("name"),
            format!("\"name {i}\"@en"),
            g.clone(),
        ));
        if i % 3 == 0 {
            for k in 0..(i % 4 + 1) {
                q.push((
                    s.clone(),
                    iri("knows"),
                    iri(&format!("s/{:05}", (i + k * 13) % 3000)),
                    g.clone(),
                ));
            }
        }
        if i % 11 == 0 {
            q.push((
                s.clone(),
                iri("says"),
                format!("<<<http://ex/s/{i:05}> <http://ex/p> \"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>>>"),
                None,
            ));
        }
        q.push((
            s,
            iri("n"),
            format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            g,
        ));
    }
    q
}

/// `layout`: `None` puts every quad in the default graph.
fn build(layout: Option<GraphLayout>) -> Vec<u8> {
    let mut o = AssembleOptions::sectioned();
    let mut quads = dataset();
    match layout {
        Some(l) => o.graph_layout = l,
        None => quads.iter_mut().for_each(|q| q.3 = None),
    }
    let (v5, _) = assemble_dataset_opts(quads, &o, |_, _| Vec::new());
    convert_image(&v5, WriteOpts::default()).unwrap()
}

fn hash(b: &[u8]) -> String {
    blake3::hash(b).to_hex().to_string()
}

#[test]
fn a_default_build_writes_the_same_bytes_as_before_the_shape_order() {
    let plain = build(None);
    let quad = build(Some(GraphLayout::Quad));
    let got = [hash(&plain), hash(&quad)];
    eprintln!(
        "default: {} ({} B)\nquad: {} ({} B)",
        got[0],
        plain.len(),
        got[1],
        quad.len()
    );
    assert_eq!(plain[4], 0x08, "a default build stays format 0x08");
    assert_eq!(quad[4], 0x08, "a default build stays format 0x08");
    // Without the `compression` feature the writer stores blocks raw.
    let want = if cfg!(feature = "compression") {
        [
            "59dd9422d5ac0f1dc97cbac5a2859dcf40744e48828d6f01b9ebfa561312bc1b",
            "dc983a8608795586b573c31de51b47ee0f5277ee52bd6a7c44e21313de23c486",
        ]
    } else {
        [
            "bb1ab9f8f41cae92a3c453c7b11e56202efe5ccd6c3ea9a08f721930310f6103",
            "44f5d45e19f00cede0ea3c09d561ba52705e871b3aac154570ac8ce1b9bfae50",
        ]
    };
    assert_eq!(got, want.map(String::from));
}
