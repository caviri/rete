//! The checkpoint glue of the external build: the live structures of
//! `extbuild.rs` (private to it, hence a child module) to and from the plain
//! data `state.json` carries (`extbuild_resume`).

use std::path::{Path, PathBuf};

use super::{ChunkInfo, MergedDict, QuadSectionFile, SectionFile, TiledSection};
use crate::extbuild_resume::{
    hex, unhex, ChunkSnap, LabelSnap, MergedSnap, QuadSnap, RunSnap, TextSnap, TiledSnap,
};
use crate::extbuild_sections::{ExtLabelSection, MergeFacts};
use crate::extbuild_spill::RunFile;
use crate::label_index::Slot;
use crate::term_order::{GroupCounts, GROUPS};

fn name_of(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub(super) fn chunk_snaps(chunks: &[ChunkInfo]) -> Vec<ChunkSnap> {
    chunks
        .iter()
        .map(|c| ChunkSnap {
            triple_count: c.triple_count,
            quad_count: c.quad_count,
            section_terms: c.section_terms,
            graph_terms: c.graph_terms,
            tri: c.tri.snap(),
            qtri: c.qtri.snap(),
        })
        .collect()
}

pub(super) fn chunks_from(snaps: &[ChunkSnap], dir: &Path) -> Vec<ChunkInfo> {
    snaps
        .iter()
        .map(|c| ChunkInfo {
            triple_count: c.triple_count,
            quad_count: c.quad_count,
            section_terms: c.section_terms,
            graph_terms: c.graph_terms,
            tri: RunFile::from_snap(dir, &c.tri),
            qtri: RunFile::from_snap(dir, &c.qtri),
        })
        .collect()
}

pub(super) fn runs_snap(runs: &[RunFile]) -> Vec<RunSnap> {
    runs.iter().map(RunFile::snap).collect()
}

pub(super) fn runs_from(snaps: &[RunSnap], dir: &Path) -> Vec<RunFile> {
    snaps.iter().map(|s| RunFile::from_snap(dir, s)).collect()
}

pub(super) fn merged_snap(m: &MergedDict, n_shared: u32) -> MergedSnap {
    MergedSnap {
        sections: m
            .section_files
            .iter()
            .map(|s| (name_of(&s.path), s.len))
            .collect(),
        term_count: m.term_count,
        has_quoted: m.has_quoted,
        n_shared,
        pred_ids: m.schema_facts.pred_ids.clone(),
        label_preds: m
            .schema_facts
            .label_preds
            .iter()
            .map(|&(id, slot)| (id, slot as u8))
            .collect(),
        shared_groups: m.schema_facts.shared_groups.0.to_vec(),
        objonly_groups: m.schema_facts.objonly_groups.0.to_vec(),
    }
}

pub(super) fn groups(v: &[u32]) -> Option<GroupCounts> {
    <[u32; GROUPS]>::try_from(v).ok().map(GroupCounts)
}

pub(super) fn merged_from(s: &MergedSnap, dir: &Path) -> Option<MergedDict> {
    let files: Vec<SectionFile> = s
        .sections
        .iter()
        .map(|(n, len)| SectionFile {
            path: dir.join(n),
            len: *len,
        })
        .collect();
    let label_preds = s
        .label_preds
        .iter()
        .map(|&(id, slot)| Slot::from_u8(slot).map(|sl| (id, sl)))
        .collect::<Option<Vec<_>>>()?;
    Some(MergedDict {
        section_files: <[SectionFile; 4]>::try_from(files).ok()?,
        term_count: s.term_count,
        has_quoted: s.has_quoted,
        schema_facts: MergeFacts {
            pred_ids: s.pred_ids.clone(),
            label_preds,
            n_shared: s.n_shared,
            shared_groups: groups(&s.shared_groups)?,
            objonly_groups: groups(&s.objonly_groups)?,
        },
    })
}

pub(super) fn tiled_snap(t: &TiledSection) -> TiledSnap {
    TiledSnap {
        head: hex(&t.head),
        tiles: name_of(&t.tiles),
        tiles_len: t.tiles_len,
        trailer: hex(&t.trailer),
    }
}

pub(super) fn tiled_from(s: &TiledSnap, dir: &Path) -> Option<TiledSection> {
    Some(TiledSection {
        head: unhex(&s.head)?,
        tiles: dir.join(&s.tiles),
        tiles_len: s.tiles_len,
        trailer: unhex(&s.trailer)?,
    })
}

pub(super) fn text_snap(t: &crate::text_index_spill::TextSection) -> TextSnap {
    TextSnap {
        head: hex(&t.head),
        table: name_of(&t.table),
        table_len: t.table_len,
        postings: name_of(&t.postings),
        postings_len: t.postings_len,
        partial: t.partial,
        named: t.named,
    }
}

pub(super) fn text_from(s: &TextSnap, dir: &Path) -> Option<crate::text_index_spill::TextSection> {
    Some(crate::text_index_spill::TextSection {
        head: unhex(&s.head)?,
        table: dir.join(&s.table),
        table_len: s.table_len,
        postings: dir.join(&s.postings),
        postings_len: s.postings_len,
        partial: s.partial,
        named: s.named,
    })
}

pub(super) fn quad_snap(q: &QuadSectionFile) -> QuadSnap {
    QuadSnap {
        path: name_of(&q.path),
        len: q.len,
        digest: hex(&q.digest),
        graph_count: q.graph_count,
        quad_count: q.quad_count,
    }
}

pub(super) fn quad_from(s: &QuadSnap, dir: &Path) -> Option<QuadSectionFile> {
    Some(QuadSectionFile {
        path: dir.join(&s.path),
        len: s.len,
        digest: <[u8; 16]>::try_from(unhex(&s.digest)?).ok()?,
        graph_count: s.graph_count,
        quad_count: s.quad_count,
    })
}

pub(super) fn label_snap(l: &ExtLabelSection) -> LabelSnap {
    LabelSnap {
        digest_and_head: hex(&l.digest_and_head),
        body: name_of(&l.body),
        entries: l.entries,
    }
}

pub(super) fn label_from(s: &LabelSnap, dir: &Path) -> Option<ExtLabelSection> {
    Some(ExtLabelSection {
        digest_and_head: unhex(&s.digest_and_head)?,
        body: dir.join(&s.body),
        entries: s.entries,
    })
}

/// A file of the spill, written whole and synced (a checkpoint's own data).
pub(super) fn write_spill_file(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let p = dir.join(name);
    let mut f = std::fs::File::create(&p)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(p)
}
