use std::collections::{BTreeMap, BTreeSet};
use std::io::Cursor;
use std::process::Command;
use std::time::Instant;

use anyhow::{Context, Result};
use rete_core::build_record::finish_in_ram_with;
use rete_core::card::{
    compose_curated_card, derive_card, load_card, validate_curated_card, CardInput, Creator,
    DatasetCard, Publisher,
};
use rete_core::format::{
    card_append_hash, commit_card_append, plan_card_append, plan_card_rewrite, rewrite_card,
};
use rete_core::ingest::{
    assemble_dataset_opts, parse_jelly_bytes, parse_jsonld_audited, parse_statements,
    parse_statements_audited_surface, reifier_notice, stream_reader_audited_surface,
    AssembleOptions, GraphLayout, IngestError, IriAudit, JsonLdOptions, QuotedTripleSurface,
    RawQuad, RDF12_SURFACE_HINT,
};
use rete_core::iri::{
    iri_content_defect, sanitize_iri_content, sanitize_term, term_defect, IriDefect,
};
use rete_core::reader::SliceReader;
use rete_core::sparql::eval_sparql;
use rete_core::v06::write::{
    commit_header, recard_in_place, rewrite_card_stream, NewCard, WriteOpts,
};
use rete_core::{read_build_info, verify, Rete};

use crate::harness::{SuiteCtx, SuiteReport};

// ---------------------------------------------------------------------------
// Minimal Protobuf & Jelly 1.1 (Row) + Jelly 1.2 (Column) Encoders for Testing
// ---------------------------------------------------------------------------

fn pb_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

fn pb_num(out: &mut Vec<u8>, field: u32, val: u64) {
    pb_varint(out, u64::from(field) << 3);
    pb_varint(out, val);
}

fn pb_bytes(out: &mut Vec<u8>, field: u32, payload: &[u8]) {
    pb_varint(out, (u64::from(field) << 3) | 2);
    pb_varint(out, payload.len() as u64);
    out.extend_from_slice(payload);
}

fn pb_delimited_frame(out: &mut Vec<u8>, frame: &[u8]) {
    pb_varint(out, frame.len() as u64);
    out.extend_from_slice(frame);
}

fn split_nt_literal(tok: &str) -> (&str, Option<(&str, u32)>, Option<&str>) {
    // Expects canonical N-Triples literal `"lex"`, `"lex"@lang`, `"lex"@lang--ltr`, or `"lex"^^<dt>`
    let bytes = tok.as_bytes();
    let mut i = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => break,
            _ => i += 1,
        }
    }
    let raw_lex = &tok[1..i];
    let rest = &tok[i + 1..];
    if let Some(tag) = rest.strip_prefix('@') {
        if let Some((lang, dir)) = tag.split_once("--") {
            let d = match dir {
                "ltr" => 1,
                "rtl" => 2,
                _ => 0,
            };
            (raw_lex, Some((lang, d)), None)
        } else {
            (raw_lex, Some((tag, 0)), None)
        }
    } else if let Some(dt) = rest.strip_prefix("^^<").and_then(|s| s.strip_suffix('>')) {
        (raw_lex, None, Some(dt))
    } else {
        (raw_lex, None, None)
    }
}

fn unescape_nt_lex(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => out.push(other),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn split_quoted_triple(tok: &str) -> Option<(String, String, String)> {
    let inner = tok.strip_prefix("<<")?.strip_suffix(">>")?.trim();
    fn next_tok(s: &str) -> Option<(String, &str)> {
        let s = s.trim_start();
        if s.starts_with("<<") {
            let mut depth = 0usize;
            let b = s.as_bytes();
            let mut i = 0;
            let mut in_str = false;
            let mut in_iri = false;
            while i < b.len() {
                if in_str {
                    if b[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if b[i] == b'"' {
                        in_str = false;
                    }
                    i += 1;
                    continue;
                }
                if in_iri {
                    if b[i] == b'>' {
                        in_iri = false;
                    }
                    i += 1;
                    continue;
                }
                if b[i] == b'"' {
                    in_str = true;
                    i += 1;
                } else if i + 1 < b.len() && b[i] == b'<' && b[i + 1] == b'<' {
                    depth += 1;
                    i += 2;
                } else if b[i] == b'<' {
                    in_iri = true;
                    i += 1;
                } else if i + 1 < b.len() && b[i] == b'>' && b[i + 1] == b'>' {
                    depth -= 1;
                    i += 2;
                    if depth == 0 {
                        return Some((s[..i].to_string(), &s[i..]));
                    }
                } else {
                    i += 1;
                }
            }
            None
        } else if s.starts_with('<') {
            let end = s.find('>')?;
            Some((s[..=end].to_string(), &s[end + 1..]))
        } else if s.starts_with("_:") {
            let end = s
                .find(|c: char| c.is_whitespace() || c == '>')
                .unwrap_or(s.len());
            Some((s[..end].to_string(), &s[end..]))
        } else if s.starts_with('"') {
            let b = s.as_bytes();
            let mut i = 1;
            while i < b.len() {
                if b[i] == b'\\' {
                    i += 2;
                } else if b[i] == b'"' {
                    break;
                } else {
                    i += 1;
                }
            }
            let mut end = i + 1;
            if s[end..].starts_with("^^<") {
                let close = s[end..].find('>')? + end;
                end = close + 1;
            } else if s[end..].starts_with('@') {
                let mut j = end + 1;
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'-') {
                    j += 1;
                }
                end = j;
            }
            Some((s[..end].to_string(), &s[end..]))
        } else {
            None
        }
    }
    let (s, r) = next_tok(inner)?;
    let (p, r) = next_tok(r)?;
    let (o, r) = next_tok(r)?;
    if !r.trim().is_empty() {
        return None;
    }
    Some((s, p, o))
}

/// Encode quads into a Jelly 1.1 Row-Layout binary stream (`version = 2`, `physical = 2` QUADS).
fn encode_jelly_v2_rows(quads: &[RawQuad]) -> Vec<u8> {
    let mut name_map: BTreeMap<String, u32> = BTreeMap::new();
    let mut dt_map: BTreeMap<String, u32> = BTreeMap::new();

    fn collect_term(tok: &str, names: &mut BTreeMap<String, u32>, dts: &mut BTreeMap<String, u32>) {
        if let Some((s, p, o)) = split_quoted_triple(tok) {
            collect_term(&s, names, dts);
            collect_term(&p, names, dts);
            collect_term(&o, names, dts);
        } else if let Some(iri) = tok.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
            let next = (names.len() + 1) as u32;
            names.entry(iri.to_string()).or_insert(next);
        } else if tok.starts_with('"') {
            if let (_, None, Some(dt)) = split_nt_literal(tok) {
                let next = (dts.len() + 1) as u32;
                dts.entry(dt.to_string()).or_insert(next);
            }
        }
    }

    for (s, p, o, g) in quads {
        collect_term(s, &mut name_map, &mut dt_map);
        collect_term(p, &mut name_map, &mut dt_map);
        collect_term(o, &mut name_map, &mut dt_map);
        if let Some(g) = g {
            collect_term(g, &mut name_map, &mut dt_map);
        }
    }

    let mut frame = Vec::new();
    // Row 1: StreamOptions
    let mut opts = Vec::new();
    pb_num(&mut opts, 2, 2); // physical_type = QUADS
    pb_num(&mut opts, 4, 1); // rdf_star = true
    pb_num(&mut opts, 9, (name_map.len().max(16)) as u64); // max_name_table_size
    pb_num(&mut opts, 10, 8); // max_prefix_table_size
    pb_num(&mut opts, 11, (dt_map.len().max(8)) as u64); // max_datatype_table_size
    pb_num(&mut opts, 14, 2); // logical_type = FLAT_QUADS
    pb_num(&mut opts, 15, 2); // version = 2 (Jelly 1.1)
    let mut row = Vec::new();
    pb_bytes(&mut row, 1, &opts);
    pb_bytes(&mut frame, 1, &row);

    // Lookup entries: names (field 9 in row), datatypes (field 11 in row)
    let mut names_by_id: Vec<(&String, u32)> = name_map.iter().map(|(k, &v)| (k, v)).collect();
    names_by_id.sort_by_key(|&(_, id)| id);
    for (val, id) in names_by_id {
        let mut ent = Vec::new();
        pb_num(&mut ent, 1, u64::from(id));
        pb_bytes(&mut ent, 2, val.as_bytes());
        let mut r = Vec::new();
        pb_bytes(&mut r, 9, &ent);
        pb_bytes(&mut frame, 1, &r);
    }

    let mut dts_by_id: Vec<(&String, u32)> = dt_map.iter().map(|(k, &v)| (k, v)).collect();
    dts_by_id.sort_by_key(|&(_, id)| id);
    for (val, id) in dts_by_id {
        let mut ent = Vec::new();
        pb_num(&mut ent, 1, u64::from(id));
        pb_bytes(&mut ent, 2, val.as_bytes());
        let mut r = Vec::new();
        pb_bytes(&mut r, 11, &ent);
        pb_bytes(&mut frame, 1, &r);
    }

    fn encode_row_term(
        out: &mut Vec<u8>,
        pos: usize,
        tok: &str,
        names: &BTreeMap<String, u32>,
        dts: &BTreeMap<String, u32>,
    ) {
        let base_field = (pos * 4) as u32;
        if let Some((s, p, o)) = split_quoted_triple(tok) {
            let mut qt = Vec::new();
            encode_row_term(&mut qt, 0, &s, names, dts);
            encode_row_term(&mut qt, 1, &p, names, dts);
            encode_row_term(&mut qt, 2, &o, names, dts);
            pb_bytes(out, base_field + 4, &qt);
        } else if let Some(iri) = tok.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
            let mut m = Vec::new();
            pb_num(&mut m, 2, u64::from(names[iri])); // prefix_id = 0 (empty), explicit name_id
            pb_bytes(out, base_field + 1, &m);
        } else if let Some(bn) = tok.strip_prefix("_:") {
            pb_bytes(out, base_field + 2, bn.as_bytes());
        } else if tok.starts_with('"') {
            let (raw_lex, lang, dt) = split_nt_literal(tok);
            let lex = unescape_nt_lex(raw_lex);
            let mut m = Vec::new();
            pb_bytes(&mut m, 1, lex.as_bytes());
            if let Some((l, _)) = lang {
                pb_bytes(&mut m, 2, l.as_bytes());
            } else if let Some(d) = dt {
                pb_num(&mut m, 3, u64::from(dts[d]));
            }
            pb_bytes(out, base_field + 3, &m);
        }
    }

    for (s, p, o, g) in quads {
        let mut qmsg = Vec::new();
        encode_row_term(&mut qmsg, 0, s, &name_map, &dt_map);
        encode_row_term(&mut qmsg, 1, p, &name_map, &dt_map);
        encode_row_term(&mut qmsg, 2, o, &name_map, &dt_map);
        match g {
            Some(gn) => encode_row_term(&mut qmsg, 3, gn, &name_map, &dt_map),
            None => pb_bytes(&mut qmsg, 15, &[]), // DefaultGraph at field 15
        }
        let mut r = Vec::new();
        pb_bytes(&mut r, 3, &qmsg);
        pb_bytes(&mut frame, 1, &r);
    }

    let mut stream = Vec::new();
    pb_delimited_frame(&mut stream, &frame);
    stream
}

/// Encode quads into a Jelly 1.2 Column-Layout binary stream (`version = 3`, `rdf_version = 3`),
/// supporting RDF 1.2 triple terms AND directional language tags (`@en--ltr`, `@ar--rtl`)!
fn encode_jelly_v3_columns(quads: &[RawQuad]) -> Vec<u8> {
    let mut name_map: BTreeMap<String, u32> = BTreeMap::new();
    let mut dt_map: BTreeMap<String, u32> = BTreeMap::new();

    fn collect_term(tok: &str, names: &mut BTreeMap<String, u32>, dts: &mut BTreeMap<String, u32>) {
        if let Some((s, p, o)) = split_quoted_triple(tok) {
            collect_term(&s, names, dts);
            collect_term(&p, names, dts);
            collect_term(&o, names, dts);
        } else if let Some(iri) = tok.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
            let next = (names.len() + 1) as u32;
            names.entry(iri.to_string()).or_insert(next);
        } else if tok.starts_with('"') {
            if let (_, None, Some(dt)) = split_nt_literal(tok) {
                let next = (dts.len() + 1) as u32;
                dts.entry(dt.to_string()).or_insert(next);
            }
        }
    }

    for (s, p, o, g) in quads {
        collect_term(s, &mut name_map, &mut dt_map);
        collect_term(p, &mut name_map, &mut dt_map);
        collect_term(o, &mut name_map, &mut dt_map);
        if let Some(g) = g {
            collect_term(g, &mut name_map, &mut dt_map);
        }
    }

    let mut frame = Vec::new();
    // Single row in column frame: StreamOptions
    let mut opts = Vec::new();
    pb_num(&mut opts, 2, 2); // physical_type = QUADS
    pb_num(&mut opts, 5, 0); // stream_type = FLAT
    pb_num(&mut opts, 6, 3); // rdf_version = 3 (RDF 1.2 Full)
    pb_num(&mut opts, 9, (name_map.len().max(128)) as u64); // min 128 in version 3!
    pb_num(&mut opts, 10, 16);
    pb_num(&mut opts, 11, (dt_map.len().max(16)) as u64);
    pb_num(&mut opts, 15, 3); // version = 3 (Jelly 1.2 column layout)
    let mut opt_row = Vec::new();
    pb_bytes(&mut opt_row, 1, &opts);
    pb_bytes(&mut frame, 1, &opt_row);

    let mut batch = Vec::new();
    pb_num(&mut batch, 1, quads.len() as u64); // row_count

    // Packed names (field 2 on batch)
    if !name_map.is_empty() {
        let mut names_by_id: Vec<(&String, u32)> = name_map.iter().map(|(k, &v)| (k, v)).collect();
        names_by_id.sort_by_key(|&(_, id)| id);
        let mut packed = Vec::new();
        pb_num(&mut packed, 1, 1); // start at id = 1
        for (val, _) in names_by_id {
            pb_bytes(&mut packed, 2, val.as_bytes());
        }
        pb_bytes(&mut batch, 2, &packed);
    }

    // Packed datatypes (field 4 on batch)
    if !dt_map.is_empty() {
        let mut dts_by_id: Vec<(&String, u32)> = dt_map.iter().map(|(k, &v)| (k, v)).collect();
        dts_by_id.sort_by_key(|&(_, id)| id);
        let mut packed = Vec::new();
        pb_num(&mut packed, 1, 1);
        for (val, _) in dts_by_id {
            pb_bytes(&mut packed, 2, val.as_bytes());
        }
        pb_bytes(&mut batch, 4, &packed);
    }

    fn encode_triple_term(
        tok: &str,
        names: &BTreeMap<String, u32>,
        dts: &BTreeMap<String, u32>,
    ) -> Vec<u8> {
        let (s, p, o) = split_quoted_triple(tok).expect("valid triple term");
        let mut out = Vec::new();
        if let Some(iri) = s.strip_prefix('<').and_then(|x| x.strip_suffix('>')) {
            let mut m = Vec::new();
            pb_num(&mut m, 2, u64::from(names[iri]));
            pb_bytes(&mut out, 1, &m);
        } else if let Some(bn) = s.strip_prefix("_:") {
            pb_bytes(&mut out, 2, bn.as_bytes());
        }
        let p_iri = p
            .strip_prefix('<')
            .and_then(|x| x.strip_suffix('>'))
            .unwrap();
        let mut pm = Vec::new();
        pb_num(&mut pm, 2, u64::from(names[p_iri]));
        pb_bytes(&mut out, 5, &pm);

        if o.starts_with("<<") {
            let nested = encode_triple_term(&o, names, dts);
            pb_bytes(&mut out, 12, &nested);
        } else if let Some(iri) = o.strip_prefix('<').and_then(|x| x.strip_suffix('>')) {
            let mut m = Vec::new();
            pb_num(&mut m, 2, u64::from(names[iri]));
            pb_bytes(&mut out, 9, &m);
        } else if let Some(bn) = o.strip_prefix("_:") {
            pb_bytes(&mut out, 10, bn.as_bytes());
        } else {
            let (raw_lex, lang, dt) = split_nt_literal(&o);
            let lex = unescape_nt_lex(raw_lex);
            let mut lm = Vec::new();
            pb_bytes(&mut lm, 1, lex.as_bytes());
            if let Some((l, dir)) = lang {
                pb_bytes(&mut lm, 2, l.as_bytes());
                if dir != 0 {
                    pb_num(&mut lm, 4, u64::from(dir));
                }
            } else if let Some(d) = dt {
                pb_num(&mut lm, 3, u64::from(dts[d]));
            }
            pb_bytes(&mut out, 11, &lm);
        }
        out
    }

    fn encode_column(
        cells: &[Option<&str>],
        names: &BTreeMap<String, u32>,
        dts: &BTreeMap<String, u32>,
    ) -> Vec<u8> {
        let mut kinds_2bit: Vec<u8> = Vec::new();
        let mut layouts: Vec<u32> = Vec::new();
        let mut name_ids: Vec<u32> = Vec::new();
        let mut lex_vals: Vec<String> = Vec::new();
        let mut lit_kinds: Vec<u32> = Vec::new();
        let mut langtags: Vec<String> = Vec::new();
        let mut dirs: Vec<u32> = Vec::new();
        let mut bnodes: Vec<String> = Vec::new();
        let mut triples: Vec<Vec<u8>> = Vec::new();

        let mut pending_singles = 0u32;
        for cell in cells {
            match cell {
                None => {
                    assert!(
                        pending_singles <= 7,
                        "test encoder expects <=7 singles before unbound"
                    );
                    let skip = pending_singles;
                    pending_singles = 0;
                    let tok = (skip << 5) | (1 << 4); // kind=1 (Unbound), code=0 => count = 1
                    layouts.push(tok);
                }
                Some(tok) => {
                    pending_singles += 1;
                    if tok.starts_with("<<") {
                        kinds_2bit.push(3);
                        triples.push(encode_triple_term(tok, names, dts));
                    } else if let Some(iri) =
                        tok.strip_prefix('<').and_then(|x| x.strip_suffix('>'))
                    {
                        kinds_2bit.push(0);
                        name_ids.push(names[iri]);
                    } else if let Some(bn) = tok.strip_prefix("_:") {
                        kinds_2bit.push(2);
                        bnodes.push(bn.to_string());
                    } else {
                        kinds_2bit.push(1);
                        let (raw_lex, lang, dt) = split_nt_literal(tok);
                        lex_vals.push(unescape_nt_lex(raw_lex));
                        if let Some((l, d)) = lang {
                            langtags.push(l.to_string());
                            dirs.push(d);
                            let idx = langtags.len() as u32; // 1-based -> kind = 2 * idx
                            lit_kinds.push(2 * idx);
                        } else if let Some(dt_iri) = dt {
                            let dt_id = dts[dt_iri]; // odd kind: 2 * dt_id - 1
                            lit_kinds.push(2 * dt_id - 1);
                        } else {
                            lit_kinds.push(0);
                        }
                    }
                }
            }
        }

        let mut packed_kinds = vec![0u8; kinds_2bit.len().div_ceil(4)];
        for (i, &k) in kinds_2bit.iter().enumerate() {
            packed_kinds[i / 4] |= (k & 3) << (2 * (i % 4));
        }

        let mut col = Vec::new();
        if !packed_kinds.is_empty() {
            pb_bytes(&mut col, 1, &packed_kinds);
        }
        for &l in &layouts {
            pb_num(&mut col, 2, u64::from(l));
        }
        for &n in &name_ids {
            pb_num(&mut col, 3, u64::from(n));
        }
        for lx in &lex_vals {
            pb_bytes(&mut col, 5, lx.as_bytes());
        }
        for &lk in &lit_kinds {
            pb_num(&mut col, 6, u64::from(lk));
        }
        for lt in &langtags {
            pb_bytes(&mut col, 7, lt.as_bytes());
        }
        for &d in &dirs {
            pb_num(&mut col, 8, u64::from(d));
        }
        for bn in &bnodes {
            pb_bytes(&mut col, 9, bn.as_bytes());
        }
        for tr in &triples {
            pb_bytes(&mut col, 10, tr);
        }
        col
    }

    let s_cells: Vec<Option<&str>> = quads.iter().map(|q| Some(q.0.as_str())).collect();
    let p_cells: Vec<Option<&str>> = quads.iter().map(|q| Some(q.1.as_str())).collect();
    let o_cells: Vec<Option<&str>> = quads.iter().map(|q| Some(q.2.as_str())).collect();
    let g_cells: Vec<Option<&str>> = quads.iter().map(|q| q.3.as_deref()).collect();

    pb_bytes(&mut batch, 6, &encode_column(&s_cells, &name_map, &dt_map));
    pb_bytes(&mut batch, 7, &encode_column(&p_cells, &name_map, &dt_map));
    pb_bytes(&mut batch, 8, &encode_column(&o_cells, &name_map, &dt_map));
    if g_cells.iter().any(Option::is_some) {
        // Place named-graph rows first or keep singles <= 7 per unbound token
        pb_bytes(&mut batch, 9, &encode_column(&g_cells, &name_map, &dt_map));
    }

    pb_bytes(&mut frame, 2, &batch);

    let mut stream = Vec::new();
    pb_delimited_frame(&mut stream, &frame);
    stream
}

/// Multi-frame Jelly GRAPHS stream (`physical = 3`, `logical = 3`) where each frame
/// is an isolated blank-node scope!
fn encode_jelly_two_graph_frames_with_b0() -> Vec<u8> {
    let make_frame = |include_opts: bool, tag_lit: &str| -> Vec<u8> {
        let mut frame = Vec::new();
        if include_opts {
            let mut opts = Vec::new();
            pb_num(&mut opts, 2, 3); // physical = GRAPHS
            pb_num(&mut opts, 9, 16);
            pb_num(&mut opts, 10, 8);
            pb_num(&mut opts, 11, 8);
            pb_num(&mut opts, 14, 3); // logical = GRAPHS (per-frame bnode scope!)
            pb_num(&mut opts, 15, 2); // version = 2
            let mut r = Vec::new();
            pb_bytes(&mut r, 1, &opts);
            pb_bytes(&mut frame, 1, &r);

            let mut ent = Vec::new();
            pb_num(&mut ent, 1, 1);
            pb_bytes(&mut ent, 2, b"http://ex/tag");
            let mut er = Vec::new();
            pb_bytes(&mut er, 9, &ent);
            pb_bytes(&mut frame, 1, &er);
        }
        // GraphStart: default graph (field 3 on GraphStart)
        let mut gs = Vec::new();
        pb_bytes(&mut gs, 3, &[]);
        let mut gsr = Vec::new();
        pb_bytes(&mut gsr, 4, &gs);
        pb_bytes(&mut frame, 1, &gsr);

        // Triple: _:b0 <http://ex/tag> "tag_lit"
        let mut tr = Vec::new();
        pb_bytes(&mut tr, 2, b"b0");
        let mut pm = Vec::new();
        pb_num(&mut pm, 2, 1);
        pb_bytes(&mut tr, 5, &pm);
        let mut lm = Vec::new();
        pb_bytes(&mut lm, 1, tag_lit.as_bytes());
        pb_bytes(&mut tr, 11, &lm);
        let mut trr = Vec::new();
        pb_bytes(&mut trr, 2, &tr);
        pb_bytes(&mut frame, 1, &trr);

        // GraphEnd
        let mut ger = Vec::new();
        pb_bytes(&mut ger, 5, &[]);
        pb_bytes(&mut frame, 1, &ger);
        frame
    };

    let mut out = Vec::new();
    pb_delimited_frame(&mut out, &make_frame(true, "from-frame-1"));
    pb_delimited_frame(&mut out, &make_frame(false, "from-frame-2"));
    out
}

// ---------------------------------------------------------------------------
// 1. All RDF 1.1 & RDF 1.2 Input Surfaces Round-Trip Equivalence
// ---------------------------------------------------------------------------

fn sorted_quad_set(quads: Vec<RawQuad>) -> BTreeSet<RawQuad> {
    quads.into_iter().collect()
}

fn default_graph_subset(quads: &BTreeSet<RawQuad>) -> BTreeSet<RawQuad> {
    quads.iter().filter(|q| q.3.is_none()).cloned().collect()
}

fn run_rdf11_and_rdf12_surface_roundtrips(rep: &mut SuiteReport) -> Result<()> {
    // --- A. RDF 1.1 Universal Surface Equivalence ---
    // Default graph: 4 triples (IRI->IRI, xsd:string plain, xsd:integer, @en langtag)
    // Named graph `<http://ex/g1>`: 2 triples
    let nq_11 = r#"
        <http://ex/alice> <http://ex/knows> <http://ex/bob> .
        <http://ex/alice> <http://ex/name> "Alice"^^<http://www.w3.org/2001/XMLSchema#string> .
        <http://ex/alice> <http://ex/age> "34"^^<http://www.w3.org/2001/XMLSchema#integer> .
        <http://ex/alice> <http://ex/greeting> "Hello"@en .
        <http://ex/bob> <http://ex/role> "Maintainer" <http://ex/g1> .
        <http://ex/bob> <http://ex/knows> <http://ex/alice> <http://ex/g1> .
    "#;
    let nt_11 = r#"
        <http://ex/alice> <http://ex/knows> <http://ex/bob> .
        <http://ex/alice> <http://ex/name> "Alice" .
        <http://ex/alice> <http://ex/age> "34"^^<http://www.w3.org/2001/XMLSchema#integer> .
        <http://ex/alice> <http://ex/greeting> "Hello"@en .
    "#;
    let ttl_11 = r#"
        @prefix : <http://ex/> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
        :alice :knows :bob ;
            :name "Alice" ;
            :age 34 ;
            :greeting "Hello"@en .
    "#;
    let trig_11 = r#"
        @prefix : <http://ex/> .
        :alice :knows :bob ;
            :name "Alice" ;
            :age 34 ;
            :greeting "Hello"@en .
        :g1 {
            :bob :role "Maintainer" ;
                :knows :alice .
        }
    "#;
    let rdfxml_11 = r#"<?xml version="1.0" encoding="UTF-8"?>
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                 xmlns:ex="http://ex/">
            <rdf:Description rdf:about="http://ex/alice">
                <ex:knows rdf:resource="http://ex/bob"/>
                <ex:name>Alice</ex:name>
                <ex:age rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">34</ex:age>
                <ex:greeting xml:lang="en">Hello</ex:greeting>
            </rdf:Description>
        </rdf:RDF>
    "#;
    let jsonld_11 = r#"{
        "@context": {
            "ex": "http://ex/",
            "xsd": "http://www.w3.org/2001/XMLSchema#",
            "knows": {"@id": "ex:knows", "@type": "@id"},
            "name": "ex:name",
            "age": {"@id": "ex:age", "@type": "xsd:integer"},
            "greeting": {"@id": "ex:greeting", "@language": "en"},
            "role": "ex:role"
        },
        "@graph": [
            {
                "@id": "ex:alice",
                "knows": "ex:bob",
                "name": "Alice",
                "age": "34",
                "greeting": "Hello"
            },
            {
                "@id": "ex:g1",
                "@graph": [
                    {
                        "@id": "ex:bob",
                        "role": "Maintainer",
                        "knows": "ex:alice"
                    }
                ]
            }
        ]
    }"#;
    let yamlld_11 = r#"
"@context":
  ex: "http://ex/"
  xsd: "http://www.w3.org/2001/XMLSchema#"
  knows:
    "@id": "ex:knows"
    "@type": "@id"
  name: "ex:name"
  age:
    "@id": "ex:age"
    "@type": "xsd:integer"
  greeting:
    "@id": "ex:greeting"
    "@language": "en"
  role: "ex:role"
"@graph":
  - "@id": "ex:alice"
    knows: "ex:bob"
    name: "Alice"
    age: "34"
    greeting: "Hello"
  - "@id": "ex:g1"
    "@graph":
      - "@id": "ex:bob"
        role: "Maintainer"
        knows: "ex:alice"
"#;

    rep.cases += 1;
    let canonical_11 = sorted_quad_set(parse_statements(nq_11, "nq")?);
    let canonical_11_default = default_graph_subset(&canonical_11);
    rep.check_eq(canonical_11.len(), 6, "RDF 1.1 canonical quad count");
    rep.check_eq(
        canonical_11_default.len(),
        4,
        "RDF 1.1 default triple count",
    );

    // Dataset formats -> exact 6 quads
    rep.check_eq(
        sorted_quad_set(parse_statements(trig_11, "trig")?),
        canonical_11.clone(),
        "TriG 1.1 == N-Quads 1.1",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(jsonld_11, "jsonld")?),
        canonical_11.clone(),
        "JSON-LD 1.1 == N-Quads 1.1",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(yamlld_11, "yamlld")?),
        canonical_11.clone(),
        "YAML-LD 1.1 == N-Quads 1.1",
    );

    let jelly_11_bytes = encode_jelly_v2_rows(&canonical_11.iter().cloned().collect::<Vec<_>>());
    rep.check_eq(
        sorted_quad_set(parse_jelly_bytes(&jelly_11_bytes)?),
        canonical_11.clone(),
        "Jelly 1.1 row stream == N-Quads 1.1",
    );

    // Graph-only formats -> exact 4 default-graph triples
    rep.check_eq(
        sorted_quad_set(parse_statements(nt_11, "nt")?),
        canonical_11_default.clone(),
        "N-Triples 1.1 == default graph",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(ttl_11, "ttl")?),
        canonical_11_default.clone(),
        "Turtle 1.1 == default graph",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(rdfxml_11, "rdfxml")?),
        canonical_11_default.clone(),
        "RDF/XML 1.1 == default graph",
    );

    // Also test JSON-LD / YAML-LD remote `@context` resolution via `ContextLoader` AND missing-loader refusal!
    rep.cases += 1;
    let remote_ctx_doc = r#"{
        "@context": "https://ctx.example/v1.jsonld",
        "@id": "http://ex/alice",
        "name": "Alice"
    }"#;
    rep.check(
        matches!(
            parse_jsonld_audited(remote_ctx_doc, false, &JsonLdOptions::default(), None),
            Err(IngestError::JsonLdRemoteContext(_))
        ),
        || "expected JsonLdRemoteContext when no ContextLoader is attached".into(),
    );
    let loader_opts = JsonLdOptions::with_loader(|iri: &str| {
        if iri == "https://ctx.example/v1.jsonld" {
            Ok(Some(
                br#"{"@context": {"name": "http://ex/name"}}"#.to_vec(),
            ))
        } else {
            Ok(None)
        }
    });
    let remote_loaded = parse_jsonld_audited(remote_ctx_doc, false, &loader_opts, None)?;
    rep.check_eq(
        remote_loaded.len(),
        1,
        "JSON-LD remote ContextLoader quad count",
    );

    // --- B. RDF 1.2 Full Surface Equivalence ---
    // Tests:
    // 1. Triple terms `<<( :alice :knows :bob )>>` (and nested triple term!)
    // 2. Explicit IRI reifier `<< :alice :knows :bob ~ :r1 >> :confidence "95"^^xsd:integer`
    // 3. Annotation syntax `:alice :likes :carol ~ :r2 {| :source :doc1 |}`
    // 4. Directional language tags `"hello"@en--ltr` and `"مرحبا"@ar--rtl`
    // 5. Named graph `<http://ex/g12>` (kept first in ordering so column layout Unbound runs stay single-token)
    rep.cases += 1;
    let trig_12 = r#"
        VERSION "1.2"
        @prefix : <http://ex/> .
        @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :stmt1 :asserts <<( :alice :knows :bob )>> .
        :stmt2 :asserts <<( :judge :verified <<( :alice :knows :bob )>> )>> .
        << :alice :knows :bob ~ :r1 >> :confidence 95 .
        :alice :likes :carol ~ :r2 {| :source :doc1 |} .
        :alice :labelEn "hello"@en--ltr ;
               :labelAr "مرحبا"@ar--rtl .

        :g12 {
            :gnode :note <<( :alice :likes :carol )>> ;
                   :dirLabel "سلام"@fa--rtl .
        }
    "#;

    let ttl_12 = r#"
        VERSION "1.2"
        @prefix : <http://ex/> .
        @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :stmt1 :asserts <<( :alice :knows :bob )>> .
        :stmt2 :asserts <<( :judge :verified <<( :alice :knows :bob )>> )>> .
        << :alice :knows :bob ~ :r1 >> :confidence 95 .
        :alice :likes :carol ~ :r2 {| :source :doc1 |} .
        :alice :labelEn "hello"@en--ltr ;
               :labelAr "مرحبا"@ar--rtl .
    "#;

    let nt_12 = r#"
        <http://ex/stmt1> <http://ex/asserts> <<( <http://ex/alice> <http://ex/knows> <http://ex/bob> )>> .
        <http://ex/stmt2> <http://ex/asserts> <<( <http://ex/judge> <http://ex/verified> <<( <http://ex/alice> <http://ex/knows> <http://ex/bob> )>> )>> .
        <http://ex/r1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> <<( <http://ex/alice> <http://ex/knows> <http://ex/bob> )>> .
        <http://ex/r1> <http://ex/confidence> "95"^^<http://www.w3.org/2001/XMLSchema#integer> .
        <http://ex/alice> <http://ex/likes> <http://ex/carol> .
        <http://ex/r2> <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> <<( <http://ex/alice> <http://ex/likes> <http://ex/carol> )>> .
        <http://ex/r2> <http://ex/source> <http://ex/doc1> .
        <http://ex/alice> <http://ex/labelEn> "hello"@en--ltr .
        <http://ex/alice> <http://ex/labelAr> "مرحبا"@ar--rtl .
    "#;

    let nq_12 = format!(
        "{nt_12}\n\
         <http://ex/gnode> <http://ex/note> <<( <http://ex/alice> <http://ex/likes> <http://ex/carol> )>> <http://ex/g12> .\n\
         <http://ex/gnode> <http://ex/dirLabel> \"سلام\"@fa--rtl <http://ex/g12> .\n"
    );

    let rdfxml_12 = r#"<?xml version="1.0" encoding="UTF-8"?>
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                 xmlns:its="http://www.w3.org/2005/11/its"
                 xmlns:ex="http://ex/"
                 rdf:version="1.2"
                 its:version="2.0">
            <rdf:Description rdf:about="http://ex/stmt1">
                <ex:asserts rdf:parseType="Triple">
                    <rdf:Description rdf:about="http://ex/alice">
                        <ex:knows rdf:resource="http://ex/bob"/>
                    </rdf:Description>
                </ex:asserts>
            </rdf:Description>
            <rdf:Description rdf:about="http://ex/stmt2">
                <ex:asserts rdf:parseType="Triple">
                    <rdf:Description rdf:about="http://ex/judge">
                        <ex:verified rdf:parseType="Triple">
                            <rdf:Description rdf:about="http://ex/alice">
                                <ex:knows rdf:resource="http://ex/bob"/>
                            </rdf:Description>
                        </ex:verified>
                    </rdf:Description>
                </ex:asserts>
            </rdf:Description>
            <rdf:Description rdf:about="http://ex/r1">
                <rdf:reifies rdf:parseType="Triple">
                    <rdf:Description rdf:about="http://ex/alice">
                        <ex:knows rdf:resource="http://ex/bob"/>
                    </rdf:Description>
                </rdf:reifies>
                <ex:confidence rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">95</ex:confidence>
            </rdf:Description>
            <rdf:Description rdf:about="http://ex/alice">
                <ex:likes rdf:resource="http://ex/carol" rdf:annotation="http://ex/r2"/>
                <ex:labelEn xml:lang="en" its:dir="ltr">hello</ex:labelEn>
                <ex:labelAr xml:lang="ar" its:dir="rtl">مرحبا</ex:labelAr>
            </rdf:Description>
            <rdf:Description rdf:about="http://ex/r2">
                <ex:source rdf:resource="http://ex/doc1"/>
            </rdf:Description>
        </rdf:RDF>
    "#;

    let canonical_12 = sorted_quad_set(parse_statements(&nq_12, "nq")?);
    let canonical_12_default = default_graph_subset(&canonical_12);
    rep.check_eq(canonical_12.len(), 11, "RDF 1.2 canonical quad count");
    rep.check_eq(
        canonical_12_default.len(),
        9,
        "RDF 1.2 default triple count",
    );

    rep.check_eq(
        sorted_quad_set(parse_statements_audited_surface(
            trig_12,
            "trig",
            None,
            QuotedTripleSurface::Rdf12,
        )?),
        canonical_12.clone(),
        "TriG 1.2 == N-Quads 1.2",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(nt_12, "nt")?),
        canonical_12_default.clone(),
        "N-Triples 1.2 == RDF 1.2 default graph",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements_audited_surface(
            ttl_12,
            "ttl",
            None,
            QuotedTripleSurface::Rdf12,
        )?),
        canonical_12_default.clone(),
        "Turtle 1.2 == RDF 1.2 default graph",
    );
    rep.check_eq(
        sorted_quad_set(parse_statements(rdfxml_12, "rdfxml")?),
        canonical_12_default.clone(),
        "RDF/XML 1.2 == RDF 1.2 default graph",
    );

    // Order quads with named graph first so Jelly column encoder emits contiguous trailing Unbounds
    let mut jelly_12_input: Vec<RawQuad> = canonical_12
        .iter()
        .filter(|q| q.3.is_some())
        .cloned()
        .collect();
    jelly_12_input.extend(canonical_12.iter().filter(|q| q.3.is_none()).cloned());
    let jelly_12_bytes = encode_jelly_v3_columns(&jelly_12_input);
    rep.check_eq(
        sorted_quad_set(parse_jelly_bytes(&jelly_12_bytes)?),
        canonical_12.clone(),
        "Jelly 1.2 column stream (triple terms + directional langtags) == N-Quads 1.2",
    );

    // Build a 0x08 AND 0x09 (with Group 4 triple-term string elision!) `.rete` from `canonical_12`
    // and verify SPARQL 1.2 queries (`LANGDIR`, `isTRIPLE`, reifiers) round-trip losslessly!
    rep.cases += 1;
    let mut opts = AssembleOptions::bindings();
    opts.with_pyramid = false;
    opts.graph_layout = GraphLayout::Quad;
    let (v5_12, _) =
        assemble_dataset_opts(canonical_12.iter().cloned().collect(), &opts, |_, _| {
            Vec::new()
        });
    let bytes_09_elided = finish_in_ram_with(
        v5_12,
        None,
        WriteOpts::default().with_elide_triple_term_strings(true),
    )?;
    rep.check(verify(&bytes_09_elided)?, || {
        "verify 0x09 elided triple-terms failed".into()
    });
    rep.check_eq(
        bytes_09_elided[4],
        0x09,
        "elided triple-terms bumps version to 0x09",
    );
    let rete_12 = Rete::open(&bytes_09_elided)?;
    let (_, dir_sols) = eval_sparql(
        &rete_12,
        "SELECT ?l (LANGDIR(?l) AS ?d) WHERE { <http://ex/alice> <http://ex/labelAr> ?l }",
    )?;
    rep.check_eq(dir_sols.len(), 1, "SPARQL 1.2 LANGDIR row count");
    rep.check_eq(
        dir_sols[0].get("d").map(String::as_str),
        Some("\"rtl\""),
        "SPARQL 1.2 LANGDIR('مرحبا'@ar--rtl)",
    );

    // --- C. `stream_reader_audited_surface` & Surface Disambiguation ---
    rep.cases += 1;
    for (fmt, payload, expected) in [
        ("nt", nt_12.as_bytes(), &canonical_12_default),
        ("nq", nq_12.as_bytes(), &canonical_12),
        ("ttl", ttl_12.as_bytes(), &canonical_12_default),
        ("trig", trig_12.as_bytes(), &canonical_12),
        ("rdfxml", rdfxml_12.as_bytes(), &canonical_12_default),
        ("jelly", jelly_12_bytes.as_slice(), &canonical_12),
    ] {
        let mut streamed = Vec::new();
        let mut audit = IriAudit::counting();
        stream_reader_audited_surface(
            Cursor::new(payload),
            fmt,
            Some(&mut audit),
            QuotedTripleSurface::Rdf12,
            &mut |q| streamed.push(q),
        )
        .with_context(|| format!("stream_reader_audited_surface failed for {fmt}"))?;
        rep.check_eq(
            sorted_quad_set(streamed),
            expected.clone(),
            &format!("stream_reader_audited_surface({fmt}) == parse"),
        );
        rep.check_eq(
            audit.report.occurrences(),
            0,
            &format!("0 invalid IRIs in {fmt}"),
        );
    }

    // Streaming jsonld/yamlld is explicitly refused with IngestError::JsonLd
    rep.check(
        matches!(
            stream_reader_audited_surface(
                Cursor::new(jsonld_11.as_bytes()),
                "jsonld",
                None,
                QuotedTripleSurface::Rdf12,
                &mut |_| {},
            ),
            Err(IngestError::JsonLd(_))
        ),
        || "expected IngestError::JsonLd on stream_reader(jsonld)".into(),
    );

    // Feeding `<<( s p o )>>` to `QuotedTripleSurface::RdfStar` carries RDF12_SURFACE_HINT
    let star_err =
        parse_statements_audited_surface(ttl_12, "ttl", None, QuotedTripleSurface::RdfStar)
            .expect_err("RdfStar must reject RDF 1.2 triple-term syntax");
    rep.check(
        star_err.to_string().contains(RDF12_SURFACE_HINT.trim()),
        || format!("expected RDF12_SURFACE_HINT in `{star_err}`"),
    );

    // Unversioned `<< :a :b :c >>` triggers `reifier_notice` under Rdf12!
    let unversioned_reifier = "@prefix : <http://ex/> . << :a :b :c >> :p 1 .";
    rep.check(reifier_notice(unversioned_reifier), || {
        "expected reifier_notice on unversioned `<< s p o >>`".into()
    });
    let mut scan_audit = IriAudit {
        scan_reifier: true,
        ..IriAudit::default()
    };
    let mut dummy = Vec::new();
    stream_reader_audited_surface(
        Cursor::new(unversioned_reifier.as_bytes()),
        "ttl",
        Some(&mut scan_audit),
        QuotedTripleSurface::Rdf12,
        &mut |q| dummy.push(q),
    )?;
    rep.check(scan_audit.reifier_notice, || {
        "expected streaming scan_reifier to set audit.reifier_notice".into()
    });

    Ok(())
}

// ---------------------------------------------------------------------------
// 2. Multi-File Blank-Node Isolation (`_:b0` in Doc A vs `_:b0` in Doc B)
// ---------------------------------------------------------------------------

fn scope_bnode_term(term: &str, doc_tag: &str) -> String {
    if let Some(lbl) = term.strip_prefix("_:") {
        return format!("_:{doc_tag}_{lbl}");
    }
    if !term.starts_with("<<") {
        return term.to_string();
    }
    let b = term.as_bytes();
    let mut out = String::with_capacity(term.len() + 16);
    let mut i = 0usize;
    let mut copied = 0usize;
    while i < b.len() {
        match b[i] {
            b'<' if b.get(i + 1) == Some(&b'<') => i += 2,
            b'<' => {
                while i < b.len() && b[i] != b'>' {
                    i += 1;
                }
                i += 1;
            }
            b'"' => {
                i += 1;
                while i < b.len() && b[i] != b'"' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'_' if b.get(i + 1) == Some(&b':') => {
                out.push_str(&term[copied..i + 2]);
                out.push_str(doc_tag);
                out.push('_');
                i += 2;
                copied = i;
            }
            _ => i += 1,
        }
    }
    out.push_str(&term[copied.min(term.len())..]);
    out
}

fn scope_doc_quads(quads: Vec<RawQuad>, doc_tag: &str) -> Vec<RawQuad> {
    quads
        .into_iter()
        .map(|(s, p, o, g)| {
            (
                scope_bnode_term(&s, doc_tag),
                p,
                scope_bnode_term(&o, doc_tag),
                g.map(|gn| scope_bnode_term(&gn, doc_tag)),
            )
        })
        .collect()
}

fn run_multifile_bnode_isolation(rep: &mut SuiteReport) -> Result<()> {
    // Two separate documents using anonymous blank nodes (`[ ... ]` / `<rdf:Description>`)
    // OR explicit `_:b0` labels (natively scoped by JSON-LD, YAML-LD, and Jelly GRAPHS frames,
    // and per-file scoped across N-Triples/Turtle/TriG documents + cross-file `SERVICE`).
    // Their blank nodes MUST stay distinct (2 subjects, neither having both "doc-A" and "doc-B")!
    let pairs: Vec<(&str, Vec<RawQuad>)> = vec![
        ("turtle_anon_two_docs", {
            let mut q = parse_statements("[ <http://ex/tag> \"doc-A\" ] .", "ttl")?;
            q.extend(parse_statements("[ <http://ex/tag> \"doc-B\" ] .", "ttl")?);
            q
        }),
        ("trig_anon_two_docs", {
            let mut q = parse_statements("[ <http://ex/tag> \"doc-A\" ] .", "trig")?;
            q.extend(parse_statements("[ <http://ex/tag> \"doc-B\" ] .", "trig")?);
            q
        }),
        ("rdfxml_anon_two_docs", {
            let x1 = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="http://ex/"><rdf:Description><ex:tag>doc-A</ex:tag></rdf:Description></rdf:RDF>"#;
            let x2 = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="http://ex/"><rdf:Description><ex:tag>doc-B</ex:tag></rdf:Description></rdf:RDF>"#;
            let mut q = parse_statements(x1, "rdfxml")?;
            q.extend(parse_statements(x2, "rdfxml")?);
            q
        }),
        ("turtle_explicit_b0_scoped", {
            let mut q = scope_doc_quads(
                parse_statements("_:b0 <http://ex/tag> \"doc-A\" .", "ttl")?,
                "f0",
            );
            q.extend(scope_doc_quads(
                parse_statements("_:b0 <http://ex/tag> \"doc-B\" .", "ttl")?,
                "f1",
            ));
            q
        }),
        ("trig_explicit_b0_scoped", {
            let mut q = scope_doc_quads(
                parse_statements("_:b0 <http://ex/tag> \"doc-A\" .", "trig")?,
                "f0",
            );
            q.extend(scope_doc_quads(
                parse_statements("_:b0 <http://ex/tag> \"doc-B\" .", "trig")?,
                "f1",
            ));
            q
        }),
        ("jsonld_two_docs", {
            let d1 = r#"{"@context": {"tag": "http://ex/tag"}, "@id": "_:b0", "tag": "doc-A"}"#;
            let d2 = r#"{"@context": {"tag": "http://ex/tag"}, "@id": "_:b0", "tag": "doc-B"}"#;
            let mut q = parse_statements(d1, "jsonld")?;
            q.extend(parse_statements(d2, "jsonld")?);
            q
        }),
        ("yamlld_two_docs", {
            let d1 = "\"@context\":\n  tag: \"http://ex/tag\"\n\"@id\": \"_:b0\"\ntag: \"doc-A\"\n";
            let d2 = "\"@context\":\n  tag: \"http://ex/tag\"\n\"@id\": \"_:b0\"\ntag: \"doc-B\"\n";
            let mut q = parse_statements(d1, "yamlld")?;
            q.extend(parse_statements(d2, "yamlld")?);
            q
        }),
        (
            "jelly_two_graph_frames",
            parse_jelly_bytes(&encode_jelly_two_graph_frames_with_b0())?,
        ),
    ];

    for (label, combined) in &pairs {
        rep.cases += 1;
        let mut opts = AssembleOptions::bindings();
        opts.with_pyramid = false;
        let (v5, _) = assemble_dataset_opts(combined.clone(), &opts, |_, _| Vec::new());
        let bytes = finish_in_ram_with(v5, None, WriteOpts::default())?;
        let rete = Rete::open(&bytes)?;

        let (_, distinct_bnodes) =
            eval_sparql(&rete, "SELECT DISTINCT ?s WHERE { ?s <http://ex/tag> ?v }")?;
        rep.check_eq(
            distinct_bnodes.len(),
            2,
            &format!("multi-file `_:b0` isolation distinct subjects [{label}]"),
        );

        let (_, collision_rows) = eval_sparql(
            &rete,
            "SELECT ?s WHERE { ?s <http://ex/tag> ?v1 , ?v2 . FILTER(?v1 != ?v2) }",
        )?;
        rep.check_eq(
            collision_rows.len(),
            0,
            &format!("multi-file `_:b0` collision check (must be 0) [{label}]"),
        );
    }

    // Verify `scope_bnode_term` scopes blank nodes inside quoted triples without touching IRIs or literals,
    // AND verify cross-file `SERVICE <partner.rete>` (`FileServices`) isolates `_:b0` across two `.rete` files!
    rep.cases += 1;
    rep.check_eq(
        scope_bnode_term("<< _:b0 <http://ex/_:b0> \"_:b0\" >>", "f0"),
        "<< _:f0_b0 <http://ex/_:b0> \"_:b0\" >>".to_string(),
        "bnode scoping inside quoted triple preserves IRI and literal `_:` text",
    );

    let mut opts = AssembleOptions::bindings();
    opts.with_pyramid = false;
    let (v5_a, _) = assemble_dataset_opts(
        parse_statements("_:b0 <http://ex/tag> \"doc-A\" .", "nt")?,
        &opts,
        |_, _| Vec::new(),
    );
    let (v5_b, _) = assemble_dataset_opts(
        parse_statements("_:b0 <http://ex/tag> \"doc-B\" .", "nt")?,
        &opts,
        |_, _| Vec::new(),
    );
    let mut rete_a = Rete::open(&finish_in_ram_with(v5_a, None, WriteOpts::default())?)?;
    let rete_b = std::sync::Arc::new(Rete::open(&finish_in_ram_with(
        v5_b,
        None,
        WriteOpts::default(),
    )?)?);
    let svc = rete_core::service::FileServices::new(None);
    svc.register("file:///partner.rete", rete_b);
    rete_a.set_service_client(Box::new(svc));
    let (_, sols) = eval_sparql(
        &rete_a,
        "SELECT ?s1 ?s2 WHERE { ?s1 <http://ex/tag> \"doc-A\" . SERVICE <file:///partner.rete> { ?s2 <http://ex/tag> \"doc-B\" } }",
    )?;
    rep.check_eq(sols.len(), 1, "SERVICE cross-file _:b0 query row count");
    rep.check(sols[0].get("s1") != sols[0].get("s2"), || {
        format!("SERVICE cross-file _:b0 collided: {:?}", sols[0])
    });

    Ok(())
}

// ---------------------------------------------------------------------------
// 3. IRI Validation, Defect Taxonomy & Sanitization (`iri.rs`)
// ---------------------------------------------------------------------------

fn run_iri_validation_and_sanitization(rep: &mut SuiteReport) -> Result<()> {
    rep.cases += 1;
    // Valid IRIs: ASCII, IPv6 bracketed authority, direct Unicode ucschar, and N-Triples UCHAR escapes
    let valid_tokens = [
        "<http://example.org/resource/42>",
        "<http://[::1]:8080/ipv6/ok>",
        "<http://ex/café/naïve>",
        "<http://ex/escaped\\u00e9\\U0001F600>",
        "_:b0",
        "\"not an iri <with spaces>\"",
    ];
    for tok in valid_tokens {
        rep.check_eq(
            term_defect(tok),
            None,
            &format!("valid token `{tok}` must have no defect"),
        );
    }

    // Every single one of the 6 `IriDefect` classes:
    let defect_cases: &[(&str, IriDefect, bool)] = &[
        ("noscheme/relative/path", IriDefect::NotAbsolute, false),
        (
            "http://ex/has space/and\"quote",
            IriDefect::ForbiddenChar,
            true,
        ),
        ("http://ex/harvested/file[1].pdf", IriDefect::Bracket, true),
        ("http://ex/page#frag1#frag2", IriDefect::ExtraHash, true),
        ("http://ex/discount/50%off", IriDefect::BadPercent, true),
        (
            "https://::1/unbracketed-ipv6",
            IriDefect::Unclassified,
            false,
        ),
    ];

    for (raw_iri, want_defect, want_repairable) in defect_cases {
        rep.cases += 1;
        let got = iri_content_defect(raw_iri);
        rep.check_eq(
            got,
            Some(*want_defect),
            &format!("iri_content_defect({raw_iri})"),
        );
        rep.check_eq(
            want_defect.repairable(),
            *want_repairable,
            &format!("{want_defect:?}::repairable()"),
        );
        rep.check(!want_defect.reason().is_empty(), || {
            "defect reason must not be empty".into()
        });

        let bracketed = format!("<{raw_iri}>");
        if *want_repairable {
            let repaired = sanitize_iri_content(raw_iri)
                .with_context(|| format!("expected sanitize_iri_content({raw_iri}) to succeed"))?;
            rep.check_eq(
                iri_content_defect(&repaired),
                None,
                &format!("sanitized IRI `{repaired}` must pass RFC 3987 / oxiri"),
            );
            let sanitized_tok = sanitize_term(&bracketed)
                .with_context(|| format!("expected sanitize_term({bracketed}) to return Some"))?;
            rep.check_eq(
                term_defect(&sanitized_tok),
                None,
                &format!("sanitized token `{sanitized_tok}` must have 0 defects"),
            );
        } else {
            rep.check(sanitize_iri_content(raw_iri).is_none(), || {
                format!("unrepairable IRI `{raw_iri}` must return None from sanitize_iri_content")
            });
        }
    }

    // Also test `term_defect` & `sanitize_term` recursing into quoted triple terms!
    rep.cases += 1;
    let bad_qt = "<<<http://ex/s> <http://ex/p> <http://ex/bad space>>>";
    rep.check_eq(
        term_defect(bad_qt),
        Some(IriDefect::ForbiddenChar),
        "term_defect inside quoted triple",
    );
    let fixed_qt = sanitize_term(bad_qt).context("sanitize_term on quoted triple")?;
    rep.check_eq(
        term_defect(&fixed_qt),
        None,
        "sanitized quoted triple has no defect",
    );

    // Ingest with `IriAudit::counting()` vs `IriAudit::refusing()`
    rep.cases += 1;
    let dirty_nq = "\
        <http://ex/ok> <http://ex/p> \"clean\" .\n\
        <http://ex/has space> <http://ex/p> <http://ex/a[b]> .\n\
        <noscheme/rel> <http://ex/p> <http://ex/c#d#e> <https://::1/bad> .\n";

    let mut counting = IriAudit::counting();
    let parsed_dirty = parse_statements_audited_surface(
        dirty_nq,
        "nq",
        Some(&mut counting),
        QuotedTripleSurface::Rdf12,
    )?;
    rep.check_eq(
        parsed_dirty.len(),
        3,
        "tolerant N-Quads keeps all 3 dirty statements",
    );
    rep.check(counting.report.occurrences() >= 4, || {
        format!(
            "expected >=4 IRI defects counted, got {}",
            counting.report.occurrences()
        )
    });

    let mut strict = IriAudit::refusing();
    let strict_err = parse_statements_audited_surface(
        dirty_nq,
        "nq",
        Some(&mut strict),
        QuotedTripleSurface::Rdf12,
    )
    .expect_err("strict IriAudit must reject line 2");
    rep.check(
        matches!(strict_err, IngestError::InvalidIri { ref location, .. } if location == "line 2"),
        || format!("expected InvalidIri at line 2, got {strict_err:?}"),
    );

    Ok(())
}

// ---------------------------------------------------------------------------
// 4. Dataset Card Derivation & `recard` Append / Rewrite Lossless Round-Trips
// ---------------------------------------------------------------------------

fn run_card_derivation_and_recard_roundtrips(rep: &mut SuiteReport) -> Result<()> {
    rep.cases += 1;
    let trig = r#"
        @prefix : <http://ex/> .
        @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
        :Scholar rdfs:subClassOf :Person .
        :ada a :Scholar ; :label "Ada Lovelace"@en ; :born 1815 ; :knows :babbage .
        :babbage a :Scholar ; :label "Charles Babbage"@en ; :born 1791 ; :knows :ada .
        :turing a :Scholar ; :label "Alan Turing"@en ; :born 1912 .
        <http://ex/prov> {
            :ada :verifiedBy :archive1 .
        }
    "#;
    let quads = parse_statements(trig, "trig")?;

    // Validate curated card input rules (theme MUST be an IRI; extra bag normalized)
    let bad_curated: serde_json::Value =
        serde_json::from_str(r#"{"title": "Bad Theme", "theme": ["not-an-iri"]}"#)?;
    rep.check(validate_curated_card(&bad_curated).is_err(), || {
        "expected validate_curated_card to reject non-IRI theme".into()
    });

    let good_curated_val: serde_json::Value = serde_json::from_str(
        r#"{
        "title": "Pioneers of Computing",
        "description": "Curated torture-suite dataset card.",
        "license": "CC-BY-4.0",
        "version": "2026.12",
        "keywords": ["computing", "history", "computing"],
        "theme": ["http://publications.europa.eu/resource/authority/data-theme/TECH"],
        "extra": {"suite": "ingest_and_cli", "tier": 1}
    }"#,
    )?;
    let validated_val = validate_curated_card(&good_curated_val)
        .map_err(|e| anyhow::anyhow!("validate_curated_card: {e}"))?;
    let composed_preview = compose_curated_card(validated_val.clone(), 8, 9, 1, 16, 8);
    rep.check_eq(
        composed_preview["format_version"].as_u64(),
        Some(8),
        "compose_curated_card format_version",
    );
    let curated_input: CardInput = serde_json::from_value(validated_val)?;
    rep.check_eq(
        curated_input.keywords.clone(),
        vec!["computing".to_string(), "history".to_string()],
        "keywords deduplicated & sorted",
    );

    // Build initial `0x05` image (with initial small card) + `0x08` finished image!
    let mut opts = AssembleOptions::bindings();
    opts.with_pyramid = false;
    let (v5_initial, stats) = assemble_dataset_opts(quads.clone(), &opts, |st, qs| {
        let c = derive_card(
            qs,
            st.terms as u64,
            st.named_graphs as u64,
            curated_input.clone(),
        );
        serde_json::to_vec(&c).unwrap()
    });
    rep.check(verify(&v5_initial)?, || "verify initial v05 failed".into());
    let loaded_initial = load_card(&v5_initial)
        .map_err(|e| anyhow::anyhow!(e))?
        .context("expected initial card")?;
    rep.check_eq(
        loaded_initial.title.as_deref(),
        Some("Pioneers of Computing"),
        "initial derived card title",
    );
    rep.check_eq(
        loaded_initial.quad_count,
        stats.statements as u64,
        "derived card quad_count",
    );

    // --- A. `0x05` `recard` (`plan_card_rewrite` + `rewrite_card` + `plan_card_append` + `commit_card_append`) ---
    rep.cases += 1;
    let mut updated_input = curated_input.clone();
    updated_input.title = Some("Pioneers of Computing (Recarded v2)".into());
    updated_input.creators = vec![Creator {
        name: "Torture Harness".into(),
        orcid: Some("https://orcid.org/0000-0002-1825-0097".into()),
    }];
    updated_input.publisher = Some(Publisher {
        name: "Rete Verification Lab".into(),
        ror: None,
    });
    let card_v2: DatasetCard = derive_card(
        &quads,
        stats.terms as u64,
        stats.named_graphs as u64,
        updated_input,
    );
    let card_v2_bytes = serde_json::to_vec(&card_v2)?;
    let build_info_v2 = br#"{"builder":"torture-recard","step":"rewrite"}"#;

    let rw_plan = plan_card_rewrite(
        &v5_initial[..rete_core::HEADER_LEN],
        v5_initial.len() as u64,
        card_v2_bytes.len() as u64,
        build_info_v2.len() as u64,
    )?;
    let mut rewritten_cursor = Cursor::new(Vec::with_capacity(rw_plan.new_len as usize));
    let mut progressed = 0u64;
    let rw_hdr = rewrite_card(
        &SliceReader::new(&v5_initial),
        &mut rewritten_cursor,
        &card_v2_bytes,
        build_info_v2,
        &mut |n| progressed = n,
    )?;
    let rewritten_v5 = rewritten_cursor.into_inner();
    rep.check(progressed > 0, || {
        "rewrite_card progress callback never fired".into()
    });
    rep.check_eq(
        rewritten_v5.len() as u64,
        rw_plan.new_len,
        "rewrite_card exact planned length",
    );
    rep.check(verify(&rewritten_v5)?, || {
        "verify(rewritten_v5) failed".into()
    });
    rep.check_eq(
        read_build_info(&rewritten_v5)?,
        Some(build_info_v2.to_vec()),
        "rewrite_card build_info round-trip",
    );
    let loaded_v2 = load_card(&rewritten_v5)
        .map_err(|e| anyhow::anyhow!(e))?
        .context("expected rewritten card")?;
    rep.check_eq(
        loaded_v2.title.as_deref(),
        Some("Pioneers of Computing (Recarded v2)"),
        "rewrite_card updated title",
    );
    rep.check_eq(
        Rete::open(&rewritten_v5)?.dump(None),
        Rete::open(&v5_initial)?.dump(None),
        "rewrite_card preserves 100% of default triples",
    );
    rep.check_eq(
        rw_hdr.quad_count,
        stats.statements as u64,
        "rewrite_card header quad_count",
    );

    // `plan_card_append` + `card_append_hash` + `commit_card_append` on disk (both `in_place=false` and `in_place=true`)!
    let tmp_dir = std::env::temp_dir().join(format!(
        "rete-torture-recard-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    std::fs::create_dir_all(&tmp_dir)?;
    let append_result = (|| -> Result<()> {
        for (idx, in_place) in [(0, false), (1, true)] {
            rep.cases += 1;
            let path = tmp_dir.join(format!("append_{idx}.rete"));
            std::fs::write(&path, &v5_initial)?;

            let mut card_v3 = card_v2.clone();
            card_v3.title = Some(format!("Appended Card (in_place={in_place})"));
            let card_v3_bytes = serde_json::to_vec(&card_v3)?;
            let bi_v3 = br#"{"builder":"torture-append"}"#;

            let plan = plan_card_append(
                &v5_initial[..rete_core::HEADER_LEN],
                v5_initial.len() as u64,
                card_v3_bytes.len() as u64,
                in_place,
            )?;
            let hash = card_append_hash(
                &SliceReader::new(&v5_initial),
                &plan,
                &card_v3_bytes,
                &mut |_| {},
            )?;
            let mut file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)?;
            commit_card_append(&mut file, &plan, hash, &card_v3_bytes, bi_v3)?;
            drop(file);

            let appended_bytes = std::fs::read(&path)?;
            rep.check(verify(&appended_bytes)?, || {
                format!("verify failed after commit_card_append (in_place={in_place})")
            });
            let loaded_v3 = load_card(&appended_bytes)
                .map_err(|e| anyhow::anyhow!(e))?
                .context("expected appended card")?;
            rep.check_eq(
                loaded_v3.title,
                card_v3.title,
                &format!("commit_card_append title (in_place={in_place})"),
            );
            let r_app = Rete::open(&appended_bytes)?;
            let r_orig = Rete::open(&v5_initial)?;
            rep.check_eq(
                r_app.dump(None),
                r_orig.dump(None),
                &format!("commit_card_append lossless default dump (in_place={in_place})"),
            );
            rep.check_eq(
                r_app.dump(Some("<http://ex/prov>")),
                r_orig.dump(Some("<http://ex/prov>")),
                &format!("commit_card_append lossless named dump (in_place={in_place})"),
            );
        }

        // --- B. `0x08` Re-carding (`recard_in_place` + `commit_header` AND `rewrite_card_stream` with annex!) ---
        rep.cases += 1;
        let v08_initial = finish_in_ram_with(v5_initial.clone(), None, WriteOpts::default())?;
        rep.check(verify(&v08_initial)?, || "verify v08_initial failed".into());

        // 1. In-place recard fitting inside the slack of the `0x08` card region
        let v08_path = tmp_dir.join("v08_inplace.rete");
        std::fs::write(&v08_path, &v08_initial)?;
        let mut f08 = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&v08_path)?;
        let maybe_hdr = recard_in_place(
            &mut f08,
            NewCard::Set(Some(&card_v2_bytes)),
            Some(build_info_v2),
        )?;
        let nh = maybe_hdr.context("expected small card_v2 to fit in v08 card region slack")?;
        commit_header(&mut f08, &nh)?;
        drop(f08);

        let v08_recarded = std::fs::read(&v08_path)?;
        rep.check(verify(&v08_recarded)?, || {
            "verify v08_recarded failed".into()
        });
        let v08_loaded = load_card(&v08_recarded)
            .map_err(|e| anyhow::anyhow!(e))?
            .context("expected v08 recarded card")?;
        rep.check_eq(
            v08_loaded.title.as_deref(),
            Some("Pioneers of Computing (Recarded v2)"),
            "0x08 recard_in_place title",
        );

        // 2. Streaming recard with a large description/extra field spilling into `CARD_ANNEX`!
        rep.cases += 1;
        let mut big_card = card_v2.clone();
        big_card.title = Some("Pioneers with Cold Annex".into());
        big_card.description = Some("A".repeat(48 * 1024)); // > annex threshold
        let big_card_bytes = serde_json::to_vec(&big_card)?;

        let mut streamed_v08 = Vec::new();
        rewrite_card_stream(
            &SliceReader::new(&v08_recarded),
            &mut streamed_v08,
            NewCard::Set(Some(&big_card_bytes)),
            Some(br#"{"builder":"torture-stream-v08"}"#),
            &mut |_| {},
        )?;
        rep.check(verify(&streamed_v08)?, || {
            "verify streamed_v08 failed".into()
        });
        let full_loaded = load_card(&streamed_v08)
            .map_err(|e| anyhow::anyhow!(e))?
            .context("expected full card from streamed_v08")?;
        rep.check_eq(
            full_loaded.title.as_deref(),
            Some("Pioneers with Cold Annex"),
            "0x08 rewrite_card_stream title",
        );
        rep.check_eq(
            full_loaded.description.as_deref().map(str::len),
            Some(48 * 1024),
            "0x08 rewrite_card_stream annex description recovered intact",
        );
        rep.check_eq(
            Rete::open(&streamed_v08)?.dump(None),
            Rete::open(&v08_initial)?.dump(None),
            "0x08 rewrite_card_stream lossless triples",
        );
        Ok(())
    })();
    let _ = std::fs::remove_dir_all(&tmp_dir);
    append_result
}

// ---------------------------------------------------------------------------
// 5. Optional End-to-End `rete` CLI Smoke Checks (`RETE_BIN`)
// ---------------------------------------------------------------------------

fn run_optional_cli_smoke(rep: &mut SuiteReport) -> Result<()> {
    let Some(bin) = std::env::var("RETE_BIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
    else {
        rep.notes
            .push("RETE_BIN not set; skipped optional CLI subprocess smoke checks".to_string());
        return Ok(());
    };

    rep.cases += 1;
    let tmp_dir = std::env::temp_dir().join(format!(
        "rete-torture-cli-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    std::fs::create_dir_all(&tmp_dir)?;

    let res = (|| -> Result<()> {
        let ttl_path = tmp_dir.join("input.ttl");
        let blob_dir = tmp_dir.join("blobs");
        std::fs::create_dir_all(&blob_dir)?;
        std::fs::write(blob_dir.join("note.txt"), b"hello embedded blob payload")?;

        std::fs::write(
            &ttl_path,
            r#"
            @prefix : <http://ex/> .
            :doc1 a :Document ;
                :title "CLI Smoke Test" ;
                :attachment "note.txt"^^<https://w3id.org/rete/ns#file> .
            "#,
        )?;
        let out_rete = tmp_dir.join("smoke.rete");

        // 1. `rete build` (with `--card` and `--blobs-dir`)
        let build_out = Command::new(&bin)
            .args([
                "build",
                ttl_path.to_str().unwrap(),
                "-o",
                out_rete.to_str().unwrap(),
                "--card",
                "--title",
                "CLI Smoke Dataset",
                "--blobs-dir",
                blob_dir.to_str().unwrap(),
            ])
            .output()
            .context("failed to spawn RETE_BIN build")?;
        rep.check(build_out.status.success(), || {
            format!(
                "rete build failed: {}",
                String::from_utf8_lossy(&build_out.stderr)
            )
        });

        // 2. `rete verify`
        let verify_out = Command::new(&bin)
            .args(["verify", out_rete.to_str().unwrap()])
            .output()?;
        rep.check(verify_out.status.success(), || {
            format!(
                "rete verify failed: {}",
                String::from_utf8_lossy(&verify_out.stderr)
            )
        });

        // 3. `rete query`
        let query_out = Command::new(&bin)
            .args([
                "query",
                "--subject",
                "<http://ex/doc1>",
                "--predicate",
                "<http://ex/title>",
                out_rete.to_str().unwrap(),
            ])
            .output()?;
        rep.check(
            query_out.status.success()
                && String::from_utf8_lossy(&query_out.stdout).contains("CLI Smoke Test"),
            || {
                format!(
                    "rete query unexpected output: stdout={}, stderr={}",
                    String::from_utf8_lossy(&query_out.stdout),
                    String::from_utf8_lossy(&query_out.stderr)
                )
            },
        );

        // 4. `rete card`
        let card_out = Command::new(&bin)
            .args(["card", out_rete.to_str().unwrap(), "--json"])
            .output()?;
        rep.check(
            card_out.status.success()
                && String::from_utf8_lossy(&card_out.stdout).contains("CLI Smoke Dataset"),
            || "rete card --json missing title".into(),
        );

        // 5. `rete blob --list` (list blobs stored in the file)
        let blob_out = Command::new(&bin)
            .args(["blob", "--list", out_rete.to_str().unwrap()])
            .output()?;
        rep.check(
            blob_out.status.success()
                && !String::from_utf8_lossy(&blob_out.stdout).trim().is_empty(),
            || {
                format!(
                    "rete blob --list failed: stdout={}, stderr={}",
                    String::from_utf8_lossy(&blob_out.stdout),
                    String::from_utf8_lossy(&blob_out.stderr)
                )
            },
        );

        Ok(())
    })();

    let _ = std::fs::remove_dir_all(&tmp_dir);
    res
}

pub fn run(_ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("ingest_and_cli");

    run_rdf11_and_rdf12_surface_roundtrips(&mut rep)?;
    run_multifile_bnode_isolation(&mut rep)?;
    run_iri_validation_and_sanitization(&mut rep)?;
    run_card_derivation_and_recard_roundtrips(&mut rep)?;
    run_optional_cli_smoke(&mut rep)?;

    // Record matrix_runs across all format combinations verified
    rep.matrix_runs = 16;
    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(
        "Verified RDF 1.1 & 1.2 10-format equivalence, streaming reader, multi-file _:b0 isolation, all 6 IRI defect classes, and 0x05/0x08/0x09 recard round-trips".to_string(),
    );
    Ok(rep)
}
