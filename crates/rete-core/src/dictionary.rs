//! Dictionary assembly: classify RDF terms by role and assign the HDT-style
//! global IDs that triple blocks reference (SPEC.md §5, §5.1).
//!
//! Four sections are built from the §5.1 front-coded primitive:
//! `shared` (used as both subject and object), `subjects` (subject-only),
//! `objects` (object-only), and `predicates`. Subject IDs run `1..=S` (shared)
//! then `S+1..` (subject-only); object IDs reuse `1..=S` for the same shared
//! terms then `S+1..` for object-only. Predicates have their own space.

use std::collections::{HashMap, HashSet};

use crate::chunk_cache::ChunkCache;
use crate::dict::{ChunkedSection, DictSectionBuilder, MultiChunkBulkLoader};
use crate::term_order::TermOrder;
use crate::terms::{NodeId, ObjectId, PredicateId, SubjectId};
use std::sync::Arc;

/// Sort a term slice ascending — in parallel when the `parallel` feature is on.
/// The front-coded dictionary sections need ascending order; doing it once here
/// (rather than per-insert in a `BTreeSet`) is the fast path for large graphs.
#[cfg(feature = "parallel")]
fn sort_terms(v: &mut [String], order: TermOrder) {
    use rayon::slice::ParallelSliceMut;
    v.par_sort_unstable_by(|a, b| order.cmp(a.as_bytes(), b.as_bytes()));
}
#[cfg(not(feature = "parallel"))]
fn sort_terms(v: &mut [String], order: TermOrder) {
    v.sort_unstable_by(|a, b| order.cmp(a.as_bytes(), b.as_bytes()));
}

/// Builds a [`Dictionary`] from observed `(subject, predicate, object)` terms.
///
/// Terms are deduped with `HashSet` during ingest (O(1) average insert, no tree
/// rebalancing) and sorted **once** in [`Self::build`]. This replaces a trio of
/// `BTreeSet<String>` whose per-insert `O(log n)` cost + a `String` allocation
/// for *every* observed term (most of them duplicates) dominated the build on
/// large graphs.
#[derive(Default)]
pub struct DictionaryBuilder {
    subjects: HashSet<String>,
    objects: HashSet<String>,
    predicates: HashSet<String>,
    /// Frequent-object promotion ([`Self::with_frequent_objects`]): how many of
    /// the most frequent object-only terms move into the shared section.
    promote: usize,
    /// Object occurrence counts, kept **instead of** `objects` while promotion
    /// is on (so a default build pays nothing for it).
    object_counts: HashMap<String, u64>,
    /// Count objects without promoting any ([`Self::with_object_counts`]).
    count_objects: bool,
    /// Entries in the three term sets — a term once per set it is in — and
    /// their string bytes ([`Self::footprint`]).
    entries: u64,
    entry_bytes: u64,
    /// How the sections sort their terms.
    order: TermOrder,
}

impl DictionaryBuilder {
    /// A builder with the process-wide writer settings
    /// ([`crate::write_opts::frequent_objects`]), sorting terms in the SPARQL
    /// order (the order of format `0x08`). `RETE_WRITE_FORMAT=5` makes the
    /// legacy byte order the default, so that hook still writes a real `0x05`
    /// image.
    pub fn new() -> Self {
        let order = crate::term_order::builder_order_override().unwrap_or_else(|| {
            if crate::build_record::writes_legacy() {
                TermOrder::Bytewise
            } else {
                TermOrder::Sparql
            }
        });
        Self::default()
            .with_order(order)
            .with_frequent_objects(crate::write_opts::frequent_objects())
    }

    /// Sort the sections' terms in `order`. The `0x05` to `0x07` generations
    /// need [`TermOrder::Bytewise`]: the tests that make an old-format input
    /// use it.
    pub fn with_order(mut self, order: TermOrder) -> Self {
        self.order = order;
        self
    }

    /// Promote the `n` most frequent **object-only** terms (by the number of
    /// statements that carry them as object; ties by term order) into the
    /// shared section (`0` = off, the default).
    ///
    /// The shared section is numbered first and in term order, so a promoted
    /// vocabulary term (a class, a scheme individual, a status literal) gets a
    /// small object id wherever it sorts ahead of the shared entities — the
    /// effect declaring the vocabulary in a TBox has, without the TBox. A
    /// promoted term keeps its object id role; the subject id it also gets is
    /// simply never used by any statement. Readers need nothing new: the shared
    /// section has always been looked up first for both roles.
    ///
    /// Set it before the first [`Self::observe`]: promotion counts objects as
    /// they are observed.
    pub fn with_frequent_objects(mut self, n: usize) -> Self {
        debug_assert!(
            self.objects.is_empty() && self.object_counts.is_empty(),
            "with_frequent_objects after observe"
        );
        self.promote = n;
        self
    }

    /// Count every object's occurrences, as promotion does, but promote
    /// nothing: [`Self::build_counted`] hands the counts of the object-only
    /// terms back instead. The memory-bounded build's chunks use it, because
    /// a term's frequency is only known once every chunk's counts are summed
    /// (`crate::extbuild`).
    // Only the memory-bounded build (`crate::extbuild`, not on wasm32) uses it.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn with_object_counts(mut self) -> Self {
        debug_assert!(
            self.objects.is_empty() && self.object_counts.is_empty(),
            "with_object_counts after observe"
        );
        self.count_objects = true;
        self
    }

    /// Whether objects are kept with their counts rather than as a set.
    fn counting(&self) -> bool {
        self.promote > 0 || self.count_objects
    }

    /// `(entries, bytes)`: the entries of the three term sets observed so far
    /// — a term once for every set it is in (subject, object, predicate) — and
    /// the bytes of their strings. What the memory-bounded build charges a
    /// chunk's dictionary against its budget, since [`Self::build`] costs a
    /// multiple of each entry.
    // Only the memory-bounded build (`crate::extbuild`, not on wasm32) uses it.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn footprint(&self) -> (u64, u64) {
        (self.entries, self.entry_bytes)
    }

    fn note_entry(&mut self, term: &str) {
        self.entries += 1;
        self.entry_bytes += term.len() as u64;
    }

    /// Record one triple's terms (IDs are assigned later, in [`Self::build`]).
    /// We probe with the borrowed `&str` first and only allocate a `String` for
    /// a genuinely new term — so a graph of N triples does far fewer than 3N
    /// allocations (each subject/predicate recurs across many triples).
    pub fn observe(&mut self, subject: &str, predicate: &str, object: &str) {
        if !self.subjects.contains(subject) {
            self.subjects.insert(subject.to_string());
            self.note_entry(subject);
        }
        if self.counting() {
            if let Some(n) = self.object_counts.get_mut(object) {
                *n += 1;
            } else {
                self.object_counts.insert(object.to_string(), 1);
                self.note_entry(object);
            }
        } else if !self.objects.contains(object) {
            self.objects.insert(object.to_string());
            self.note_entry(object);
        }
        if !self.predicates.contains(predicate) {
            self.predicates.insert(predicate.to_string());
            self.note_entry(predicate);
        }
    }

    /// Record a **graph name** as a term in the subject role — how the quad
    /// index (SPEC.md §6.5) makes graph names dictionary ids. It lands in the
    /// shared section when the name is also an object, else in the
    /// subject-only section.
    pub fn observe_graph(&mut self, graph: &str) {
        if !self.subjects.contains(graph) {
            self.subjects.insert(graph.to_string());
            self.note_entry(graph);
        }
    }

    pub fn build(self) -> Dictionary {
        self.build_inner().0
    }

    /// [`Self::build`] for a builder made [`Self::with_object_counts`]: also
    /// returns, for every object-only term in the order of the object-only
    /// section (local ids `1..`), the number of statements that carry it.
    /// Empty when objects were not counted.
    // Only the memory-bounded build (`crate::extbuild`, not on wasm32) uses it.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn build_counted(self) -> (Dictionary, Vec<u64>) {
        self.build_inner()
    }

    fn build_inner(self) -> (Dictionary, Vec<u64>) {
        // Sort each role's terms once (ascending) — identical output order to
        // the old BTreeSet iteration, but without the per-insert tree cost.
        let mut subjects: Vec<String> = self.subjects.into_iter().collect();
        let mut predicates: Vec<String> = self.predicates.into_iter().collect();
        let order = self.order;
        sort_terms(&mut subjects, order);
        sort_terms(&mut predicates, order);

        // A term is "shared" when it appears as both a subject and an object.
        let subject_set: HashSet<&str> = subjects.iter().map(String::as_str).collect();

        // The object terms: a plain set, or (promotion on) the count map, used
        // as-is rather than converted, so no second table over every object.
        let count_objects = self.count_objects;
        let object_set = if self.promote > 0 || count_objects {
            ObjectTerms::Counted(self.object_counts)
        } else {
            ObjectTerms::Plain(self.objects)
        };
        // Frequent-object promotion: the top `promote` object-only terms by
        // statement count (ties by term order) join the shared section.
        let mut promoted: Vec<String> = Vec::new();
        if let (true, ObjectTerms::Counted(counts)) = (self.promote > 0, &object_set) {
            let mut top: Vec<(&String, u64)> = counts
                .iter()
                .filter(|(t, _)| !subject_set.contains(t.as_str()))
                .map(|(t, &n)| (t, n))
                .collect();
            let k = self.promote.min(top.len());
            if k > 0 && k < top.len() {
                top.select_nth_unstable_by(k - 1, |a, b| {
                    b.1.cmp(&a.1).then_with(|| order.cmp_str(a.0, b.0))
                });
            }
            top.truncate(k);
            promoted = top.into_iter().map(|(t, _)| t.clone()).collect();
            sort_terms(&mut promoted, order);
        }
        let promoted_set: HashSet<&str> = promoted.iter().map(String::as_str).collect();

        let mut shared_b = DictSectionBuilder::new().with_order(order);
        let mut subj_b = DictSectionBuilder::new().with_order(order);
        let mut obj_b = DictSectionBuilder::new().with_order(order);
        let mut pred_b = DictSectionBuilder::new().with_order(order);

        // Subjects ascending: shared (also an object) vs subject-only. Promoted
        // objects are merged into the shared run in term order.
        let mut promoted_iter = promoted.iter().peekable();
        for s in &subjects {
            if object_set.contains(s) {
                while let Some(p) =
                    promoted_iter.next_if(|p| order.cmp_str(p, s) == std::cmp::Ordering::Less)
                {
                    shared_b.push(p.clone());
                }
                shared_b.push(s.clone());
            } else {
                subj_b.push(s.clone());
            }
        }
        for p in promoted_iter {
            shared_b.push(p.clone());
        }
        // Objects ascending: object-only (shared terms were emitted above),
        // with their counts when the caller asked for them.
        // RDF-star: a quoted triple only ever appears in subject/object position,
        // so a single prefix scan of those term sets detects the whole file.
        let mut has_quoted_triples = subjects.iter().any(|s| s.starts_with("<<"));
        let mut object_only_counts: Vec<u64> = Vec::new();
        let mut take_object = |o: &String, n: u64| {
            has_quoted_triples |= o.starts_with("<<");
            if !subject_set.contains(o.as_str()) && !promoted_set.contains(o.as_str()) {
                obj_b.push(o.clone());
                if count_objects {
                    object_only_counts.push(n);
                }
            }
        };
        match object_set {
            ObjectTerms::Counted(counts) if count_objects => {
                let mut objects: Vec<(String, u64)> = counts.into_iter().collect();
                sort_counted_terms(&mut objects, order);
                for (o, n) in &objects {
                    take_object(o, *n);
                }
            }
            object_set => {
                let mut objects: Vec<String> = object_set.into_terms();
                sort_terms(&mut objects, order);
                for o in &objects {
                    take_object(o, 0);
                }
            }
        }
        for p in &predicates {
            pred_b.push(p.clone());
        }

        let shared = shared_b.build();
        let mut dict = Dictionary::from_sections_ordered(
            [shared, subj_b.build(), obj_b.build(), pred_b.build()],
            order,
        );
        dict.has_quoted_triples = has_quoted_triples;
        (dict, object_only_counts)
    }
}

/// Sort `(term, count)` pairs by term — the terms are distinct, so the
/// count never decides. In parallel when the `parallel` feature is on.
fn sort_counted_terms(v: &mut [(String, u64)], order: TermOrder) {
    #[cfg(feature = "parallel")]
    {
        use rayon::slice::ParallelSliceMut;
        v.par_sort_unstable_by(|a, b| order.cmp(a.0.as_bytes(), b.0.as_bytes()));
    }
    #[cfg(not(feature = "parallel"))]
    v.sort_unstable_by(|a, b| order.cmp(a.0.as_bytes(), b.0.as_bytes()));
}

/// The object terms a [`DictionaryBuilder`] observed: a set, or the
/// occurrence counts frequent-object promotion needs.
enum ObjectTerms {
    Plain(HashSet<String>),
    Counted(HashMap<String, u64>),
}

impl ObjectTerms {
    fn contains(&self, term: &str) -> bool {
        match self {
            ObjectTerms::Plain(s) => s.contains(term),
            ObjectTerms::Counted(m) => m.contains_key(term),
        }
    }

    fn into_terms(self) -> Vec<String> {
        match self {
            ObjectTerms::Plain(s) => s.into_iter().collect(),
            ObjectTerms::Counted(m) => m.into_keys().collect(),
        }
    }
}

/// Reusable per-window scratch for [`Dictionary::resolve_window`]: one job list
/// per section (`(local_id, out_slot)` pairs) and the resolved-term output.
/// Held across windows by the export loop so a window allocates only when a
/// buffer must grow.
#[derive(Default)]
pub struct WindowResolver {
    /// Jobs per dictionary section (shared, subject-only, object-only,
    /// predicates): each `(section-local id, output slot)`.
    jobs: [Vec<(u32, usize)>; 4],
    /// Resolved terms, indexed by output slot `row * 3 + {0:s, 1:p, 2:o}`.
    out: Vec<Option<String>>,
}

/// The most chunks one id-list prefetch ([`Dictionary::prefetch_subject_terms`],
/// [`Dictionary::prefetch_node_terms`]) faults in a single batch. A batch holds
/// every body it fetched until all are cached, so this bounds that transient
/// (512 chunks of ≤64 KiB: ≤32 MiB) however many ids a caller passes; a longer
/// list goes out in several batches.
const PREFETCH_BATCH_CHUNKS: usize = 512;

/// The most chunks the predicate section may have for a query with a variable
/// predicate to read all of it up front ([`Dictionary::prefetch_lookups_with`]).
const WHOLE_PREDICATE_CHUNKS: usize = 4;

/// The chunk of each section a caller last decoded a term from
/// ([`Dictionary::node_term_held`]).
#[derive(Default)]
pub(crate) struct TermHold([crate::dict::ChunkHold; 4]);

/// A read-only dictionary mapping terms ↔ role-specific IDs.
///
/// Holds the four sections as [`ChunkedSection`]s — local files keep each
/// section as one resident chunk; a lazily-opened remote file faults
/// individual chunks in on first touch. Lookups never re-parse a header.
pub struct Dictionary {
    /// shared, subjects, objects, predicates.
    sections: [ChunkedSection; 4],
    shared_len: u32,
    shared_len_u64: u64,
    /// Whether any term is an RDF-star quoted triple (`<< … >>`). Set at build
    /// time (from the observed terms); `false` on the read path, where the
    /// header's `FLAG_HAS_QUOTED_TRIPLES` is the source of truth instead.
    has_quoted_triples: bool,
    /// Faults the chunks of several sections in one batch (a ranged open);
    /// `None` = section by section (local, or no batch reader).
    multi_bulk: Option<MultiChunkBulkLoader>,
    /// The literal object ids ([`Self::literal_objects`]), once found.
    literal_objects: std::sync::OnceLock<LiteralObjects>,
    /// Rebuilds the terms of the subject-only chunks the file stores no body
    /// for (a derived IRI family, [`crate::derived`]); `None` when it has none.
    derived: Option<crate::derived::DerivedTerms>,
    /// Terms of local edits that the file does not hold, with ids above every
    /// range of the file's own (see [`crate::overlay`]); `None` without edits,
    /// and then no lookup or decode looks at it.
    pub(crate) overlay: Option<Box<crate::overlay::TermOverlay>>,
    /// The file's blob section ([`crate::blob`]), when it has one: reference
    /// terms expand through it at the output boundary.
    blobs: Option<crate::blob::BlobStore>,
    /// Structured `(s_node, p_id, o_node)` triple-terms section
    /// ([`crate::triple_terms`]), when `P_TRIPLE_TERMS` is present.
    triple_terms: Option<Arc<crate::triple_terms::TripleTerms>>,
}

/// Which object ids are literals. The literals of a section are one run of
/// consecutive ids in either term order: up to `0x07` literal tokens (`"…`)
/// sort before quoted triples (`<<…`), IRIs (`<…`) and blank nodes (`_:…`), so
/// the run is the section's start; in the `0x08` order it follows the blank
/// nodes and IRIs and the group counts of the root say where it is. The shared
/// section's are normally none (a literal is never a subject).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiteralObjects {
    /// Shared object ids `shared.0+1..=shared.1` are literals.
    pub shared: (u32, u32),
    /// `S`, the shared-term count: object ids above it are object-only.
    pub n_shared: u32,
    /// Object-only object ids `S+only.0+1..=S+only.1` are literals.
    pub only: (u32, u32),
}

impl LiteralObjects {
    /// Is every object id in `lo..=hi` a literal?
    pub fn covers(&self, lo: u32, hi: u32) -> bool {
        let within = |(a, b): (u64, u64)| lo as u64 > a && hi as u64 <= b;
        lo <= hi
            && (within((self.shared.0 as u64, self.shared.1 as u64))
                || within((
                    self.n_shared as u64 + self.only.0 as u64,
                    self.n_shared as u64 + self.only.1 as u64,
                )))
    }

    /// Is object id `o` a literal?
    pub fn contains(&self, o: u32) -> bool {
        self.covers(o, o)
    }
}

impl Dictionary {
    /// Rebuild from four serialized sections (shared, subjects, objects,
    /// predicates), e.g. when reading a `.rete` file. The four sections share one
    /// [`ChunkCache`] (unlimited cap here, so every section body stays resident
    /// exactly as before).
    pub fn from_sections(sections: [Vec<u8>; 4]) -> Self {
        Self::from_sections_ordered(sections, TermOrder::Bytewise)
    }

    /// [`Self::from_sections`] for sections whose terms are sorted in `order`.
    pub fn from_sections_ordered(sections: [Vec<u8>; 4], order: TermOrder) -> Self {
        let cache = ChunkCache::unlimited_arc();
        let mut section_index = 0u8;
        let chunked = sections.map(|bytes| {
            let s = ChunkedSection::local(bytes, cache.clone(), section_index).with_order(order);
            section_index += 1;
            s
        });
        Self::from_chunked_sections(chunked)
    }

    /// How the terms of the four sections are ordered.
    pub fn order(&self) -> TermOrder {
        self.sections[0].order()
    }

    /// Rebuild from four already-chunked sections (the remote lazy-open path).
    pub fn from_chunked_sections(sections: [ChunkedSection; 4]) -> Self {
        let shared_len = sections[0].term_count();
        let shared_len_u64 = sections[0].term_count_u64();
        Dictionary {
            sections,
            shared_len,
            shared_len_u64,
            has_quoted_triples: false,
            multi_bulk: None,
            literal_objects: std::sync::OnceLock::new(),
            derived: None,
            overlay: None,
            blobs: None,
            triple_terms: None,
        }
    }

    /// The object ids that are literals (see [`LiteralObjects`]): two binary
    /// searches per section for where the `"` tokens start and end, each in the
    /// one chunk the boundary routes to — two chunk faults at most on a lazy
    /// open, done once. `None` when a chunk cannot be read, which a caller
    /// treats as "not proven".
    pub fn literal_objects(&self) -> Option<LiteralObjects> {
        if let Some(found) = self.literal_objects.get() {
            return Some(*found);
        }
        // The SPARQL order puts literals after blank nodes and IRIs, as one run
        // (text, then typed): the section's group counts say where.
        if self.order() == TermOrder::Sparql {
            let run = |si: usize| -> Option<(u32, u32)> {
                let g = self.sections[si].groups()?;
                Some((g.lit_start(), g.lit_end()))
            };
            let found = LiteralObjects {
                shared: run(0)?,
                n_shared: self.shared_len,
                only: run(2)?,
            };
            return Some(*self.literal_objects.get_or_init(|| found));
        }
        // `"` is 0x22 and `#` the next byte: a literal token sorts in
        // [`"`, `#`), and nothing a well-formed file holds sorts before it.
        // A failed read is not cached, so the next query tries again.
        let run = |si: usize| -> Option<(u32, u32)> {
            Some((self.sections[si].rank("\"")?, self.sections[si].rank("#")?))
        };
        let found = LiteralObjects {
            shared: run(0)?,
            n_shared: self.shared_len,
            only: run(2)?,
        };
        Some(*self.literal_objects.get_or_init(|| found))
    }

    /// Say which derived IRI families the subject-only section has chunks for
    /// ([`crate::derived`]). The section must already know its elided chunks.
    pub(crate) fn with_derived(mut self, families: Vec<crate::derived::Family>) -> Self {
        if !families.is_empty() {
            self.derived = Some(crate::derived::DerivedTerms::new(families));
        }
        self
    }

    /// The derived IRI families of this dictionary, if any.
    pub fn derived_families(&self) -> &[crate::derived::Family] {
        self.derived.as_ref().map_or(&[], |d| d.families())
    }

    /// Hand a dictionary with derived families the index it reads their inputs
    /// from. Until it has one, a derived term does not resolve.
    /// Attach the file's blob section ([`crate::blob`]).
    pub fn with_blobs(mut self, store: crate::blob::BlobStore) -> Self {
        self.blobs = Some(store);
        self
    }

    /// The file's blob section, if it has one.
    pub fn blobs(&self) -> Option<&crate::blob::BlobStore> {
        self.blobs.as_ref()
    }

    /// [`for_each_object_raw`](Self::for_each_object_raw) with each term's object id.
    pub fn for_each_object_raw_id(&self, mut f: impl FnMut(ObjectId, &str)) {
        for id in 1..=self.shared_len {
            if let Some(t) = self.sections[0].term(id) {
                f(id, &t);
            }
        }
        for id in 1..=self.object_only_count() {
            if let Some(t) = self.sections[2].term(id) {
                f(self.shared_len + id, &t);
            }
        }
    }

    /// Calls `f(object id, token)` for every object term in `[lo, hi)` of the
    /// section order (shared section, then object-only): a range scan by prefix,
    /// two binary searches per section. `None` when a chunk cannot be read.
    pub fn for_each_object_between(
        &self,
        lo: &str,
        hi: &str,
        mut f: impl FnMut(ObjectId, &str),
    ) -> Option<()> {
        for (si, base) in [(0usize, 0u32), (2usize, self.shared_len)] {
            let sec = &self.sections[si];
            let (a, b) = (sec.rank(lo)?, sec.rank(hi)?);
            for id in a.checked_add(1)?..=b {
                let t = sec.term(id)?;
                f(base.checked_add(id)?, &t);
            }
        }
        Some(())
    }

    /// Every object term as the file holds it: a reference term is not expanded.
    /// For checks that open each stored item.
    pub fn for_each_object_raw(&self, mut f: impl FnMut(&str)) {
        for id in 1..=self.shared_len {
            if let Some(t) = self.sections[0].term(id) {
                f(&t);
            }
        }
        for id in 1..=self.object_only_count() {
            if let Some(t) = self.sections[2].term(id) {
                f(&t);
            }
        }
    }

    /// Attach the file's structured triple-terms section ([`crate::triple_terms`]).
    pub fn with_triple_terms(mut self, tt: Arc<crate::triple_terms::TripleTerms>) -> Self {
        self.triple_terms = Some(tt);
        self
    }

    /// The file's structured triple-terms section, if `P_TRIPLE_TERMS` is set.
    pub fn triple_terms(&self) -> Option<&crate::triple_terms::TripleTerms> {
        self.triple_terms.as_deref()
    }

    /// Every stored [`crate::blob::BlobRef`] in this dictionary, ordered by
    /// section offset (`rel`), without reading or expanding `BLOB_DATA`.
    pub fn stored_blob_refs(&self) -> Vec<crate::blob::BlobRef> {
        if self.blobs.is_none() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for si in [0usize, 2usize] {
            let sec = &self.sections[si];
            if sec.term_count() == 0 {
                continue;
            }
            let (lo, hi) = if sec.order() == TermOrder::Sparql {
                let start = sec
                    .rank("\"0\"^^<http://a>")
                    .map(|r| r + 1)
                    .or_else(|| sec.groups().map(|g| g.text_end() + 1))
                    .unwrap_or(1);
                let end = sec
                    .rank("\":\"^^<http://a>")
                    .or_else(|| sec.groups().map(|g| g.lit_end()))
                    .unwrap_or_else(|| sec.term_count());
                (start, end)
            } else {
                (1, sec.term_count())
            };
            if lo > hi {
                continue;
            }
            for batch_start in (lo..=hi).step_by(4096) {
                let batch_end = (batch_start + 4095).min(hi);
                let mut jobs: Vec<(u32, usize)> = (batch_start..=batch_end)
                    .enumerate()
                    .map(|(slot, id)| (id, slot))
                    .collect();
                sec.for_each_resolved(&mut jobs, &mut |_, bytes| {
                    if let Ok(s) = std::str::from_utf8(bytes) {
                        if let Some(r) = crate::blob::BlobRef::parse_token(s) {
                            out.push(r);
                        }
                    }
                });
            }
        }
        out.sort_unstable_by_key(|r| r.rel);
        out.dedup_by_key(|r| r.rel);
        out
    }

    /// A term token as the output shows it: a reference term expanded to the
    /// `xsd:base64Binary` literal it stands for; any other token unchanged.
    pub fn expand_blob(&self, t: String) -> String {
        match &self.blobs {
            Some(b) if crate::blob::is_ref_token(&t) => b.expand(&t).unwrap_or(t),
            _ => t,
        }
    }

    pub fn wire_derived(&self, index: Arc<crate::index::GraphIndex>) {
        if let Some(d) = &self.derived {
            d.wire(index);
        }
    }

    /// The subject-only chunk holding section-local id `local`.
    pub(crate) fn subject_only_chunk(&self, local: u32) -> Option<usize> {
        self.sections[1].chunk_of_id(local)
    }

    /// After a section's `resolve_into`: fill the jobs of subject-only ids in
    /// derived chunks, which it left empty.
    fn fill_derived(&self, jobs: &[(u32, usize)], out: &mut [Option<String>]) {
        let Some(d) = &self.derived else { return };
        let todo: Vec<(u32, usize)> = jobs
            .iter()
            .copied()
            .filter(|&(id, slot)| out[slot].is_none() && self.sections[1].id_is_elided(id))
            .collect();
        if !todo.is_empty() {
            d.terms(self, &todo, out);
        }
    }

    /// Fill any elided slots of node section `si` (`0..3`) — both `0x09` Group 4
    /// triple-term elided chunks and `0x08` derived subject-only IRI chunks.
    fn fill_elided_section(&self, si: usize, jobs: &[(u32, usize)], out: &mut [Option<String>]) {
        if let Some(tt) = &self.triple_terms {
            if self.sections[si].has_elided() {
                for &(id, slot) in jobs {
                    if out[slot].is_none() && self.sections[si].id_is_elided_u64(id as u64) {
                        out[slot] = tt.term_in_section(self, si, id as u64);
                    }
                }
            }
        }
        if si == 1 {
            self.fill_derived(jobs, out);
        }
    }

    /// The subject-only ids among unified node ids (those that can be derived).
    fn derived_locals(&self, nodes: &[NodeId]) -> Vec<u32> {
        if self.derived.is_none() {
            return Vec::new();
        }
        nodes
            .iter()
            .filter_map(|&n| match self.node_section_id(n) {
                Some((1, local)) => Some(local),
                _ => None,
            })
            .collect()
    }

    /// Warm what decoding these subject-only ids in derived chunks reads.
    fn prefetch_derived(&self, locals: impl IntoIterator<Item = u32>) {
        let Some(d) = &self.derived else { return };
        let ids: Vec<u32> = locals
            .into_iter()
            .filter(|&l| self.sections[1].id_is_elided(l))
            .collect();
        if !ids.is_empty() {
            d.prefetch(self, &ids);
        }
    }

    /// Attach a cross-section chunk fetcher (see [`MultiChunkBulkLoader`]):
    /// the term prefetchers then fault every section's missing chunks in one
    /// batch instead of one batch per section.
    pub(crate) fn with_multi_bulk_loader(mut self, loader: MultiChunkBulkLoader) -> Self {
        self.multi_bulk = Some(loader);
        self
    }

    /// Fault, in one batched read across all four sections, the directory
    /// leaves `leaves[si]` of each section — the routing step that must precede
    /// reading a chunk. Routing a term or an id to its chunk faults its leaf, so
    /// routing them one at a time was one dependent read per leaf and section.
    /// A no-op on sections whose directory is resident.
    fn fault_leaves(&self, leaves: &[Vec<usize>; 4]) {
        let across: Vec<(&dyn crate::index::LeafDir, &[usize])> = leaves
            .iter()
            .enumerate()
            .filter(|(_, lis)| !lis.is_empty())
            .filter_map(|(si, lis)| {
                let d: &dyn crate::index::LeafDir = self.sections[si].leaf_dir()?;
                Some((d, lis.as_slice()))
            })
            .collect();
        crate::index::ensure_leaves_across(&across);
    }

    /// Fault the chunks `want[si]` of each section, at most `batch` chunks
    /// per read. With a cross-section fetcher every missing chunk goes out in
    /// one batch (round trips: one, not one per section); without one, each
    /// section batches its own. A failed batch leaves the chunks for the
    /// per-chunk loader, which retries them lookup by lookup. Purely a cache
    /// warmer: results never depend on it.
    fn prefetch_sections(&self, want: &[Vec<usize>; 4], batch: usize) {
        let batch = batch.max(2);
        if let Some(multi) = &self.multi_bulk {
            let pairs: Vec<(u8, usize)> = want
                .iter()
                .enumerate()
                .flat_map(|(si, cis)| {
                    self.sections[si]
                        .missing_chunks(cis)
                        .into_iter()
                        .map(move |ci| (si as u8, ci))
                })
                .collect();
            // A single missing chunk costs the same either way: leave it to
            // the per-chunk loader, as a section's own batch does.
            if pairs.len() < 2 {
                return;
            }
            for part in pairs.chunks(batch) {
                if let Some(bodies) = multi(part) {
                    if bodies.len() == part.len() {
                        for (&(si, ci), body) in part.iter().zip(bodies) {
                            self.sections[si as usize].seed_chunk(ci, body);
                        }
                    }
                }
            }
            return;
        }
        for (si, cis) in want.iter().enumerate() {
            for part in cis.chunks(batch) {
                self.sections[si].prefetch_chunks(part);
            }
        }
    }

    /// Total number of distinct terms across all four sections.
    pub fn term_count(&self) -> u64 {
        let base: u64 = self.sections.iter().map(|s| s.term_count_u64()).sum();
        match &self.overlay {
            Some(ov) => base.saturating_add(ov.term_count() as u64),
            None => base,
        }
    }

    /// Set the byte cap of the shared chunk cache (bounded-export phase 2).
    /// `u64::MAX` (the default from every open) means unlimited — no eviction,
    /// residency identical to the pre-budget design. A finite cap evicts
    /// least-recently-used chunk bodies down to it on every fault, so a full
    /// dump's peak dictionary residency is bounded rather than the whole
    /// decompressed dictionary. All four sections share one cache; setting it on
    /// each is idempotent (they are the same `Arc`).
    pub fn set_cache_cap(&self, cap: u64) {
        for s in &self.sections {
            s.cache().set_cap(cap);
        }
    }

    /// Heap bytes the four sections' chunk directories hold for as long as
    /// the dictionary is open (see [`ChunkedSection::directory_bytes`]).
    ///
    /// [`ChunkedSection::directory_bytes`]: crate::dict::ChunkedSection::directory_bytes
    pub fn directory_bytes(&self) -> u64 {
        self.sections.iter().map(|s| s.directory_bytes()).sum()
    }

    /// The current chunk-cache byte cap (`u64::MAX` = unlimited).
    pub fn cache_cap(&self) -> u64 {
        self.sections[0].cache().cap()
    }

    /// A snapshot of the shared chunk cache's observability counters — for
    /// `RETE_OPEN_DEBUG` accounting and the eviction tests.
    pub fn cache_stats(&self) -> crate::chunk_cache::CacheStats {
        self.sections[0].cache().stats()
    }

    /// Does this dataset contain RDF-star quoted triples? Meaningful only for a
    /// freshly built dictionary (a read-back one carries the truth in the file
    /// header's `FLAG_HAS_QUOTED_TRIPLES`, not here).
    pub fn has_quoted_triples(&self) -> bool {
        self.has_quoted_triples
    }

    /// Record whether the dataset holds quoted triples (a read-back dictionary
    /// takes it from the file header).
    pub fn set_has_quoted_triples(&mut self, v: bool) {
        self.has_quoted_triples = v;
    }

    /// Did any lazy chunk fetch fail since this dictionary was opened — or
    /// since the last [`reset_load_failure`](Self::reset_load_failure)?
    pub fn load_incomplete(&self) -> bool {
        self.sections.iter().any(|s| s.load_incomplete())
    }

    /// Forget recorded fetch failures across every section (see
    /// `GraphIndex::reset_load_failure` — the per-query reset for resident
    /// sessions). Failed chunks were never cached, so they simply retry.
    pub fn reset_load_failure(&self) {
        self.sections.iter().for_each(|s| s.reset_load_failure());
    }

    /// Batch-fault every unloaded chunk of every section (no-op for local
    /// dictionaries). Callers about to resolve *every* term — export, dump —
    /// call this once so the sweep coalesces into a few range reads instead
    /// of one fetch per chunk.
    pub fn prefetch_all(&self) {
        for s in &self.sections {
            s.prefetch_all();
        }
    }

    /// Batch-fault just the chunks needed to resolve a bounded result set:
    /// `node_ids` are unified-node ids (the `Val::Id(id)` with `id >= 0`),
    /// `predicate_ids` are predicate-space ids. Groups them by `(section,
    /// chunk)` and coalesces each section's faults into a few range reads —
    /// turning "one request per distinct output term" into "a handful per
    /// query". No-op for a local dictionary (every chunk is already resident).
    pub fn prefetch_terms(&self, node_ids: &[u32], predicate_ids: &[u32]) {
        self.prefetch_terms_batched(node_ids, predicate_ids, usize::MAX);
    }

    /// 64-bit twin of [`Self::prefetch_terms`].
    pub fn prefetch_terms_u64(&self, node_ids: &[u64], predicate_ids: &[u64]) {
        self.prefetch_terms_batched_u64(node_ids, predicate_ids, usize::MAX);
    }

    /// 64-bit twin of [`Self::prefetch_terms_batched`].
    pub fn prefetch_terms_batched_u64(
        &self,
        node_ids: &[u64],
        predicate_ids: &[u64],
        batch: usize,
    ) {
        if self.derived.is_some() {
            let locals: Vec<u32> = node_ids
                .iter()
                .filter_map(|&n| match self.node_section_id_u64(n) {
                    Some((1, local)) => u32::try_from(local).ok(),
                    _ => None,
                })
                .collect();
            self.prefetch_derived(locals);
        }
        let mut leaves: [Vec<usize>; 4] = Default::default();
        for &n in node_ids {
            if let Some((si, local)) = self.node_section_id_u64(n) {
                leaves[si].extend(self.sections[si].leaf_of_id_u64(local));
            }
        }
        for &p in predicate_ids {
            leaves[3].extend(self.sections[3].leaf_of_id_u64(p));
        }
        self.fault_leaves(&leaves);
        let mut want: [std::collections::BTreeSet<usize>; 4] = Default::default();
        for &n in node_ids {
            if let Some((si, ci)) = self.node_chunk_u64(n) {
                want[si].insert(ci);
            }
        }
        for &p in predicate_ids {
            if let Some(ci) = self.sections[3].chunk_of_id_u64(p) {
                want[3].insert(ci);
            }
        }
        let want: [Vec<usize>; 4] = want.map(|set| set.into_iter().collect());
        self.prefetch_sections(&want, batch);
    }

    /// [`prefetch_terms`](Self::prefetch_terms), faulting at most `batch` chunks
    /// per bulk read. A bulk read holds every chunk it fetches — the coalesced
    /// span, the per-chunk slices and the decoded bodies — until all of them
    /// are cached, so an unbatched prefetch of a scattered window materialized
    /// up to thousands of chunks at once, outside every cache cap. A bounded
    /// export batches it so that transient stays a few MB.
    pub fn prefetch_terms_batched(&self, node_ids: &[u32], predicate_ids: &[u32], batch: usize) {
        self.prefetch_derived(self.derived_locals(node_ids));
        let mut leaves: [Vec<usize>; 4] = Default::default();
        for &n in node_ids {
            if let Some((si, local)) = self.node_section_id(n) {
                leaves[si].extend(self.sections[si].leaf_of_id(local));
            }
        }
        for &p in predicate_ids {
            leaves[3].extend(self.sections[3].leaf_of_id(p));
        }
        self.fault_leaves(&leaves);
        let mut want: [std::collections::BTreeSet<usize>; 4] = Default::default();
        for &n in node_ids {
            if let Some((si, ci)) = self.node_chunk(n) {
                want[si].insert(ci);
            }
        }
        for &p in predicate_ids {
            if let Some(ci) = self.sections[3].chunk_of_id(p) {
                want[3].insert(ci);
            }
        }
        let want: [Vec<usize>; 4] = want.map(|set| set.into_iter().collect());
        self.prefetch_sections(&want, batch);
    }

    /// Does any section fault chunk bodies in on demand (a lazy or ranged
    /// open)? `false` for a resident dictionary, where every prefetch is a no-op.
    pub fn faults_chunks(&self) -> bool {
        self.sections.iter().any(|s| s.faults_chunks())
    }

    /// Batch-fault every chunk that looking these terms up will read, so the
    /// lookups that follow are cache hits: **one** batched read (one round trip
    /// remotely) instead of one dependent fetch per term and section.
    ///
    /// `node_terms` are looked up as nodes ([`node_of_term`](Self::node_of_term),
    /// [`subject_id`](Self::subject_id), [`object_id`](Self::object_id)), which
    /// probe the shared section and then the subject-only or object-only one —
    /// so all three routed chunks are fetched, plus those of the other spelling
    /// of a string literal (`"x"` ↔ `"x"^^xsd:string`). `pred_terms` are looked
    /// up in the predicate section. The routing is the lookup's own
    /// ([`ChunkedSection::chunk_for_term`]), read off the resident chunk
    /// directories. Purely a cache warmer: no-op on a resident dictionary, and
    /// a failed batch leaves every chunk to the per-lookup loader.
    ///
    /// [`ChunkedSection::chunk_for_term`]: crate::dict::ChunkedSection::chunk_for_term
    pub fn prefetch_lookups<'a>(
        &self,
        node_terms: impl IntoIterator<Item = &'a str>,
        pred_terms: impl IntoIterator<Item = &'a str>,
    ) {
        self.prefetch_lookups_with(node_terms, pred_terms, false);
    }

    /// [`prefetch_lookups`](Self::prefetch_lookups), and with `all_predicates`
    /// the whole predicate section too when it is small (at most
    /// [`WHOLE_PREDICATE_CHUNKS`] chunks, a few hundred bytes to a few KiB on
    /// real files). A pattern with a variable predicate decodes and
    /// canonicalizes every predicate it matches: reading them with the
    /// constants costs no round trip of its own, where reading them when the
    /// first rows arrive was two (the leaf, then the chunk).
    pub(crate) fn prefetch_lookups_with<'a>(
        &self,
        node_terms: impl IntoIterator<Item = &'a str>,
        pred_terms: impl IntoIterator<Item = &'a str>,
        all_predicates: bool,
    ) {
        self.prefetch_lookups_and_terms(node_terms, pred_terms, all_predicates, &[], &[]);
    }

    /// [`prefetch_lookups_with`](Self::prefetch_lookups_with), and the chunks
    /// that resolving `node_ids` and `predicate_ids` to strings
    /// ([`prefetch_terms`](Self::prefetch_terms)) will read, in the same two
    /// batches: every routing leaf of both in one read, every chunk of both in
    /// one. Looking terms up and decoding ids are independent, so doing the one
    /// after the other doubled the dependent reads on a leafed dictionary.
    pub(crate) fn prefetch_lookups_and_terms<'a>(
        &self,
        node_terms: impl IntoIterator<Item = &'a str>,
        pred_terms: impl IntoIterator<Item = &'a str>,
        all_predicates: bool,
        node_ids: &[u32],
        predicate_ids: &[u32],
    ) {
        if !self.faults_chunks() {
            return;
        }
        // Both term lists are walked twice (routing needs the leaves, which are
        // faulted together first), so hold them.
        self.prefetch_derived(self.derived_locals(node_ids));
        let node_terms: Vec<&'a str> = node_terms.into_iter().collect();
        // A term of a derived family is looked up through its two inputs: read
        // theirs in the same batches.
        let inputs: Vec<String> = match &self.derived {
            Some(d) => node_terms.iter().flat_map(|t| d.lookup_terms(t)).collect(),
            None => Vec::new(),
        };
        let node_terms: Vec<&str> = node_terms
            .iter()
            .copied()
            .chain(inputs.iter().map(String::as_str))
            .collect();
        let pred_terms: Vec<&'a str> = pred_terms.into_iter().collect();
        let mut leaves: [Vec<usize>; 4] = Default::default();
        for &term in &node_terms {
            let alias = crate::terms::string_literal_alias(term);
            for t in std::iter::once(term).chain(alias.as_deref()) {
                for (si, ls) in leaves.iter_mut().enumerate().take(3) {
                    ls.extend(self.sections[si].leaf_for_term(t));
                }
            }
        }
        for &term in &pred_terms {
            leaves[3].extend(self.sections[3].leaf_for_term(term));
        }
        let whole_preds = all_predicates
            && (1..=WHOLE_PREDICATE_CHUNKS).contains(&self.sections[3].chunk_total());
        if whole_preds {
            leaves[3].extend(self.sections[3].all_leaves());
        }
        for &n in node_ids {
            if let Some((si, local)) = self.node_section_id(n) {
                leaves[si].extend(self.sections[si].leaf_of_id(local));
            }
        }
        for &p in predicate_ids {
            leaves[3].extend(self.sections[3].leaf_of_id(p));
        }
        self.fault_leaves(&leaves);
        let mut want: [std::collections::BTreeSet<usize>; 4] = Default::default();
        for term in node_terms {
            let alias = crate::terms::string_literal_alias(term);
            for t in std::iter::once(term).chain(alias.as_deref()) {
                for (si, set) in want.iter_mut().enumerate().take(3) {
                    if let Some(ci) = self.sections[si].chunk_for_term(t) {
                        set.insert(ci);
                    }
                }
            }
        }
        for term in pred_terms {
            if let Some(ci) = self.sections[3].chunk_for_term(term) {
                want[3].insert(ci);
            }
        }
        if whole_preds {
            want[3].extend(0..self.sections[3].chunk_total());
        }
        for &n in node_ids {
            if let Some((si, ci)) = self.node_chunk(n) {
                want[si].insert(ci);
            }
        }
        for &p in predicate_ids {
            if let Some(ci) = self.sections[3].chunk_of_id(p) {
                want[3].insert(ci);
            }
        }
        let want: [Vec<usize>; 4] = want.map(|set| set.into_iter().collect());
        self.prefetch_sections(&want, PREFETCH_BATCH_CHUNKS);
    }

    /// The `(section, chunk)` holding a unified node id — mirrors the section
    /// routing in [`node_term`](Self::node_term).
    fn node_chunk(&self, node: u32) -> Option<(usize, usize)> {
        self.node_chunk_u64(node as u64)
    }

    fn node_chunk_u64(&self, node: u64) -> Option<(usize, usize)> {
        let (si, local) = self.node_section_id_u64(node)?;
        Some((si, self.sections[si].chunk_of_id_u64(local)?))
    }

    /// The `(section, section-local id)` of a unified node id — mirrors the
    /// section routing in [`node_term`](Self::node_term).
    fn node_section_id(&self, node: u32) -> Option<(usize, u32)> {
        let (si, local) = self.node_section_id_u64(node as u64)?;
        Some((si, u32::try_from(local).ok()?))
    }

    /// 64-bit `(section, 1-based local id)` for a unified node id in `0..S+Su+Oo`.
    pub fn node_section_id_u64(&self, node: u64) -> Option<(usize, u64)> {
        if node >= self.base_node_count_u64() {
            return None; // out of range or an overlay edit's term
        }
        let s = self.shared_len_u64;
        let su = self.subject_only_count_u64();
        let id = node.checked_add(1)?;
        Some(if node < s.saturating_add(su) {
            if id <= s {
                (0, id)
            } else {
                (1, id - s)
            }
        } else {
            let id = id - su;
            if id <= s {
                (0, id)
            } else {
                (2, id - s)
            }
        })
    }

    /// Number of shared terms `S`.
    pub fn shared_count(&self) -> u32 {
        self.shared_len
    }

    /// Exact 64-bit number of shared terms `S`.
    pub fn shared_count_u64(&self) -> u64 {
        self.shared_len_u64
    }

    /// Number of subject-only terms `Su`.
    pub fn subject_only_count(&self) -> u32 {
        self.sections[1].term_count()
    }

    /// Exact 64-bit number of subject-only terms `Su`.
    pub fn subject_only_count_u64(&self) -> u64 {
        self.sections[1].term_count_u64()
    }

    /// Number of object-only terms `Oo`.
    pub fn object_only_count(&self) -> u32 {
        self.sections[2].term_count()
    }

    /// Exact 64-bit number of object-only terms `Oo`.
    pub fn object_only_count_u64(&self) -> u64 {
        self.sections[2].term_count_u64()
    }

    /// Number of predicate terms.
    pub fn predicate_count(&self) -> u32 {
        self.sections[3].term_count()
    }

    /// Exact 64-bit number of predicate terms `P`.
    pub fn predicate_count_u64(&self) -> u64 {
        self.sections[3].term_count_u64()
    }

    /// [`subject_term`](Self::subject_term) for many ids at once: one
    /// chunk-ordered, single-pass walk per section
    /// ([`ChunkedSection::resolve_into`]) instead of a fault and a run walk per
    /// id — the difference between a whole-dictionary pass taking minutes and
    /// taking hours. `out[i]` is exactly what `subject_term(ids[i])` returns.
    ///
    /// [`ChunkedSection::resolve_into`]: crate::dict::ChunkedSection::resolve_into
    pub fn subject_terms(&self, ids: &[SubjectId]) -> Vec<Option<String>> {
        self.role_terms(ids, 1)
    }

    /// [`object_term`](Self::object_term) for many ids at once — see
    /// [`subject_terms`](Self::subject_terms).
    pub fn object_terms(&self, ids: &[ObjectId]) -> Vec<Option<String>> {
        self.role_terms(ids, 2)
    }

    /// [`object_terms`](Self::object_terms) for a pass that must not hold the
    /// terms: `each(slot, term)` gets the term of `ids[slot]` as it is decoded,
    /// and nothing is kept, so memory is one term and the chunk cache however
    /// large the terms are (a window of literals that embed files decodes to
    /// gigabytes as a `Vec<String>`). Called once for every id
    /// `object_term(id)` resolves, in ascending id order — the shared block's
    /// ids are the smaller ones — so for ascending `ids` in slot order; an id
    /// with no term is skipped.
    pub fn for_each_object_term(&self, ids: &[ObjectId], each: &mut dyn FnMut(usize, &str)) {
        let mut shared = Vec::new();
        let mut rest = Vec::new();
        for (slot, &id) in ids.iter().enumerate() {
            if id <= self.shared_len {
                shared.push((id, slot));
            } else {
                rest.push((id - self.shared_len, slot));
            }
        }
        if self.sections[0].has_elided() || self.sections[2].has_elided() {
            shared.sort_unstable();
            rest.sort_unstable();
            for (id, slot) in shared {
                if let Some(t) = self.node_section_term_u64(0, id as u64) {
                    each(slot, &t);
                }
            }
            for (id, slot) in rest {
                if let Some(t) = self.node_section_term_u64(2, id as u64) {
                    each(slot, &t);
                }
            }
            return;
        }
        let mut text = |slot: usize, bytes: &[u8]| each(slot, &String::from_utf8_lossy(bytes));
        self.sections[0].for_each_resolved(&mut shared, &mut text);
        self.sections[2].for_each_resolved(&mut rest, &mut text);
    }

    /// Shared ids route to section 0, the rest to `own` (1 subjects, 2 objects)
    /// with the shared block subtracted — the routing of `subject_term` /
    /// `object_term`.
    fn role_terms(&self, ids: &[u32], own: usize) -> Vec<Option<String>> {
        let mut out = vec![None; ids.len()];
        let mut shared = Vec::new();
        let mut rest = Vec::new();
        // Ids of local edits' terms (above the file's own) decode one by one.
        let last = match (&self.overlay, own) {
            (None, _) => u32::MAX,
            (Some(_), 1) => self.shared_len.saturating_add(self.subject_only_count()),
            (Some(_), _) => self.shared_len.saturating_add(self.object_only_count()),
        };
        for (slot, &id) in ids.iter().enumerate() {
            if id > last {
                out[slot] = if own == 1 {
                    self.subject_term(id)
                } else {
                    self.object_term(id)
                };
            } else if id <= self.shared_len {
                shared.push((id, slot));
            } else {
                rest.push((id - self.shared_len, slot));
            }
        }
        self.sections[0].resolve_into(&mut shared, &mut out);
        self.sections[own].resolve_into(&mut rest, &mut out);
        self.fill_elided_section(0, &shared, &mut out);
        self.fill_elided_section(own, &rest, &mut out);
        out
    }

    // --- unified node space (for graph algorithms / the pyramid) ----------
    //
    // Subjects and objects use *separate* ID spaces that overlap on shared
    // terms; the pyramid needs one node per distinct term. We lay them out as:
    //   [0 .. S)            shared
    //   [S .. S+Su)         subject-only
    //   [S+Su .. S+Su+Oo)   object-only

    /// Total distinct graph nodes `N = S + Su + Oo`.
    pub fn node_count(&self) -> u32 {
        match &self.overlay {
            Some(ov) => ov.node_count(),
            None => self.base_node_count(),
        }
    }

    /// Exact 64-bit total distinct graph nodes `N = S + Su + Oo`.
    pub fn node_count_u64(&self) -> u64 {
        match &self.overlay {
            Some(ov) => {
                let extra = ov.node_count().saturating_sub(self.base_node_count()) as u64;
                self.base_node_count_u64().saturating_add(extra)
            }
            None => self.base_node_count_u64(),
        }
    }

    /// The nodes of the file itself, `S + Su + Oo`: an id at or past it is
    /// a local edit's ([`crate::overlay`]).
    pub(crate) fn base_node_count(&self) -> u32 {
        u32::try_from(self.base_node_count_u64()).unwrap_or(u32::MAX)
    }

    /// Exact 64-bit base node count `S + Su + Oo` (never overflows across the `2^32` boundary).
    pub fn base_node_count_u64(&self) -> u64 {
        self.shared_len_u64
            .saturating_add(self.subject_only_count_u64())
            .saturating_add(self.object_only_count_u64())
    }

    /// Unified node ID for a subject-role ID. Shared and subject-only IDs are
    /// already contiguous (`1..=S+Su`), so this is just `sid - 1`.
    pub fn subject_node(&self, sid: SubjectId) -> NodeId {
        // saturating_sub: a corrupt block may carry id 0; valid ids are ≥1 so this
        // is identical for well-formed files but never underflow-panics.
        sid.saturating_sub(1)
    }

    /// 64-bit unified node ID for a 1-based subject-role ID (`sid - 1`).
    pub fn subject_id_to_node_u64(&self, sid: u64) -> u64 {
        sid.saturating_sub(1)
    }

    /// The subject-role ID of a unified node ID, when the node is a subject
    /// (shared or subject-only): the inverse of [`Self::subject_node`]. An
    /// object-only node has none. No term is decoded.
    pub fn node_subject_id(&self, node: NodeId) -> Option<SubjectId> {
        if node < self.shared_len.saturating_add(self.subject_only_count()) {
            return Some(node + 1);
        }
        self.overlay.as_ref()?.node_subject_id(self, node)
    }

    /// Unified node ID for an object-role ID: shared stay at `oid-1`, object-only
    /// IDs are shifted past the subject-only block.
    pub fn object_node(&self, oid: ObjectId) -> NodeId {
        if let Some(ov) = &self.overlay {
            if let Some(node) = ov.object_node(oid) {
                return node;
            }
        }
        if oid <= self.shared_len {
            oid.saturating_sub(1)
        } else {
            // Saturating: a corrupt tile may carry an object id near u32::MAX;
            // the result is then past every node and resolves to nothing.
            oid.saturating_sub(1)
                .saturating_add(self.subject_only_count())
        }
    }

    /// 64-bit unified node ID for a 1-based object-role ID: shared (`1..=S`) map
    /// to `oid - 1`, object-only (`S+1..=S+Oo`) shift past `Su` to `oid - 1 + Su`.
    pub fn object_id_to_node_u64(&self, oid: u64) -> u64 {
        if let Some(ov) = &self.overlay {
            if let Ok(oid32) = u32::try_from(oid) {
                if let Some(node) = ov.object_node(oid32) {
                    return node as u64;
                }
            }
        }
        if oid <= self.shared_len_u64 {
            oid.saturating_sub(1)
        } else {
            oid.saturating_sub(1)
                .saturating_add(self.subject_only_count_u64())
        }
    }

    /// [`node_term`](Self::node_term) for a caller that decodes many nodes
    /// (see [`crate::dict::ChunkedSection::term_held`]): `hold` is the
    /// caller's, one per dictionary.
    pub(crate) fn node_term_held_u64(&self, node: u64, hold: &mut TermHold) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if node >= self.base_node_count_u64() {
                return u32::try_from(node).ok().and_then(|n| ov.node_term(self, n));
            }
        }
        let (si, local) = self.node_section_id_u64(node)?;
        if let Some(t) = self.sections[si].term_held_u64(local, &mut hold.0[si]) {
            return Some(t);
        }
        if !self.sections[si].id_is_elided_u64(local) {
            return None;
        }
        if let Some(tt) = &self.triple_terms {
            if let Some(t) = tt.term_in_section(self, si, local) {
                return Some(t);
            }
        }
        // A subject-only id in a chunk the file derives (`crate::derived`)
        // stores no text: rebuild it, as `subject_only_term` does for the
        // unheld path.
        match &self.derived {
            Some(d) if si == 1 => u32::try_from(local).ok().and_then(|l| d.term(self, l)),
            _ => None,
        }
    }

    /// [`predicate_term`](Self::predicate_term), as [`Self::node_term_held_u64`].
    pub(crate) fn predicate_term_held_u64(&self, id: u64, hold: &mut TermHold) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if id > self.predicate_count_u64() {
                return u32::try_from(id)
                    .ok()
                    .and_then(|p| ov.predicate_term(self, p));
            }
        }
        self.sections[3].term_held_u64(id, &mut hold.0[3])
    }

    /// Resolve a unified node ID back to its term.
    pub fn node_term(&self, node: NodeId) -> Option<String> {
        self.node_to_term_u64(node as u64)
    }

    /// Resolve a 64-bit unified node ID (`0..S+Su+Oo`) back to its term string.
    pub fn node_to_term_u64(&self, node: u64) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if node >= self.base_node_count_u64() {
                return u32::try_from(node).ok().and_then(|n| ov.node_term(self, n));
            }
        }
        let s = self.shared_len_u64;
        let su = self.subject_only_count_u64();
        let id = node.checked_add(1)?;
        if node < s.saturating_add(su) {
            self.subject_term_u64(id)
        } else {
            self.object_term_u64(id - su)
        }
    }

    /// Batch-fault the dictionary chunks that decoding these subject-role ids
    /// will touch — one coalesced read per section instead of a blocking round
    /// trip per id. Purely a cache warmer (resident sections no-op).
    pub fn prefetch_subject_terms(&self, ids: &[SubjectId]) {
        // An edit's subject id (above the file's) has nothing to fetch.
        let last = match &self.overlay {
            Some(_) => self.shared_len.saturating_add(self.subject_only_count()),
            None => u32::MAX,
        };
        self.prefetch_derived(
            ids.iter()
                .filter(|&&id| id > self.shared_len && id <= last)
                .map(|&id| id - self.shared_len),
        );
        let mut per_section: [Vec<usize>; 2] = Default::default();
        for &id in ids.iter().filter(|&&id| id <= last) {
            let (si, local) = if id <= self.shared_len {
                (0usize, id)
            } else {
                (1, id - self.shared_len)
            };
            if let Some(ci) = self.sections[si].chunk_of_term(local) {
                per_section[si].push(ci);
            }
        }
        let [shared, subjects] = per_section;
        self.prefetch_sorted([shared, subjects, Vec::new(), Vec::new()]);
    }

    /// Sort, dedup and fault each section's chunk list (one batch across
    /// sections when the dictionary has a cross-section fetcher), at most
    /// [`PREFETCH_BATCH_CHUNKS`] chunks per read.
    fn prefetch_sorted(&self, mut want: [Vec<usize>; 4]) {
        for cis in &mut want {
            cis.sort_unstable();
            cis.dedup();
        }
        self.prefetch_sections(&want, PREFETCH_BATCH_CHUNKS);
    }

    /// [`prefetch_subject_terms`](Self::prefetch_subject_terms) for unified
    /// node ids — the id space solution rows carry. Warms every chunk a batch
    /// of row decodes (a FILTER's string ops, the projection) is about to
    /// fault, using [`node_term`](Self::node_term)'s exact routing.
    pub fn prefetch_node_terms(&self, nodes: &[NodeId]) {
        self.prefetch_derived(self.derived_locals(nodes));
        let su = self.subject_only_count();
        let mut per_section: [Vec<usize>; 3] = Default::default();
        for &node in nodes {
            // Checked: row ids come from tiles, which may be corrupt.
            let Some(id) = node.checked_add(1) else {
                continue;
            };
            let (si, local) = if node < self.shared_len.saturating_add(su) {
                let sid = id;
                if sid <= self.shared_len {
                    (0usize, sid)
                } else {
                    (1, sid - self.shared_len)
                }
            } else {
                let oid = id - su;
                if oid <= self.shared_len {
                    (0, oid)
                } else {
                    (2, oid - self.shared_len)
                }
            };
            if let Some(ci) = self.sections[si].chunk_of_term(local) {
                per_section[si].push(ci);
            }
        }
        let [shared, subjects, objects] = per_section;
        self.prefetch_sorted([shared, subjects, objects, Vec::new()]);
    }

    /// Unified node ID for a term, resolving via subject role then object role.
    /// A string literal also matches its other spelling (`"x"` ↔
    /// `"x"^^xsd:string`, one RDF 1.1 term; see [`Self::subject_id`]).
    pub fn node_of_term(&self, term: &str) -> Option<NodeId> {
        let found = self.base_node_of_term(term);
        match &self.overlay {
            Some(ov) if found.is_none() => ov.node_of_term(term),
            _ => found,
        }
    }

    /// 64-bit unified node ID (`0..S+Su+Oo`) for `term`.
    pub fn term_to_node_u64(&self, term: &str) -> Option<u64> {
        let found = self.base_node_of_term_u64(term);
        match &self.overlay {
            Some(ov) if found.is_none() => ov.node_of_term(term).map(|n| n as u64),
            _ => found,
        }
    }

    /// [`node_of_term`](Self::node_of_term) in the file's own dictionary, not
    /// the terms of local edits.
    pub(crate) fn base_node_of_term(&self, term: &str) -> Option<NodeId> {
        // A string literal in the SPARQL order: both spellings in one search
        // of each section.
        let found =
            if self.order() == TermOrder::Sparql && self.base_node_count_u64() <= u32::MAX as u64 {
                match crate::terms::string_literal_alias(term) {
                    Some(alias) => self.node_of_string(term, &alias),
                    None => self
                        .node_of_term_each_u64(term)
                        .and_then(|n| u32::try_from(n).ok()),
                }
            } else {
                self.node_of_term_each_u64(term)
                    .and_then(|n| u32::try_from(n).ok())
            };
        // A constant that is no term of the file may be a value the file seals.
        found.or_else(|| self.sealed_object_id(term).map(|id| self.object_node(id)))
    }

    /// The node of the literal `term` as a sealed value, when a key that was
    /// given seals it: through the blind index, with no decryption
    /// ([`crate::seal`]). `None` without a key, without sealed literals, or when
    /// the file has no such value under the keys given.
    pub fn node_of_sealed_literal(&self, term: &str) -> Option<NodeId> {
        self.sealed_object_id(term).map(|id| self.object_node(id))
    }

    /// The literal a sealed-literal reference term `t` stands for, when a key
    /// that was given opens it; `None` for any other term, without the key, or
    /// when the item does not open (the failure is noted, see
    /// [`crate::seal::take_open_error`]). A file item (a sealed base64 value) is
    /// not expanded here.
    pub fn expand_sealed_literal(&self, t: &str) -> Option<String> {
        let b = self.blobs.as_ref()?;
        if !crate::seal::is_sealed_token(t) {
            return None;
        }
        b.expand_literal(t)
    }

    /// Does the file seal the literal objects of this predicate (`<iri>`)?
    pub fn is_sealed_predicate(&self, predicate: &str) -> bool {
        self.blobs
            .as_ref()
            .is_some_and(|b| b.is_sealed_predicate(predicate))
    }

    /// The object id of the sealed literal `term`, when a key that was given seals
    /// it. The blind index only proposes: the term at that id must be a sealed
    /// literal of that slot, and its item must decrypt to `term` itself. A hit
    /// that fails either check is damage (noted), and no match.
    fn sealed_object_id(&self, term: &str) -> Option<ObjectId> {
        let b = self.blobs.as_ref()?;
        let alias = crate::terms::string_literal_alias(term);
        for token in std::iter::once(term).chain(alias.as_deref()) {
            for (slot, id) in b.index_candidates(token) {
                let at = format!("seal index: slot {slot}, object id {id}");
                let Some(r) = self
                    .object_term_stored(id)
                    .and_then(|t| crate::seal::SealedRef::parse_token(&t))
                    .filter(|r| r.slot == slot && r.is_literal())
                else {
                    b.note_damage(format!("{at} is not a sealed literal of that slot"));
                    continue;
                };
                match b.open_literal(&r) {
                    Some(Ok(t)) if *t == *token => return Some(id),
                    Some(Ok(_)) => {
                        b.note_damage(format!("{at} names another value than the one searched"))
                    }
                    Some(Err(e)) => b.note_damage(e),
                    None => {}
                }
            }
        }
        None
    }

    /// The term of object id `id` as the file stores it (a reference term stays one).
    pub(crate) fn object_term_stored(&self, id: ObjectId) -> Option<String> {
        if id == 0 {
            return None;
        }
        if id <= self.shared_len {
            self.sections[0].term(id)
        } else {
            self.sections[2].term(id - self.shared_len)
        }
    }

    pub(crate) fn base_node_of_term_u64(&self, term: &str) -> Option<u64> {
        let found =
            if self.order() == TermOrder::Sparql && self.base_node_count_u64() <= u32::MAX as u64 {
                match crate::terms::string_literal_alias(term) {
                    Some(alias) => self.node_of_string(term, &alias).map(u64::from),
                    None => self.node_of_term_each_u64(term),
                }
            } else {
                self.node_of_term_each_u64(term)
            };
        found.or_else(|| {
            self.sealed_object_id(term)
                .map(|id| u64::from(self.object_node(id)))
        })
    }

    /// [`node_of_term`](Self::node_of_term) for a string literal `term` whose
    /// other spelling is `alias`: `term` in the shared, subject-only and
    /// object-only sections, then `alias` in the same order, as two passes
    /// would find them, with each section searched once where the search for
    /// one spelling settles the other ([`ChunkedSection::lookup_pair`]).
    fn node_of_string(&self, term: &str, alias: &str) -> Option<NodeId> {
        let term_is_plain = term.len() < alias.len();
        let (lo, hi) = if term_is_plain {
            (term, alias)
        } else {
            (alias, term)
        };
        let node = |si: usize, id: u32| -> Option<NodeId> {
            Some(match si {
                0 => self.subject_node(id),
                1 => self.subject_node(self.shared_len.checked_add(id)?),
                _ => self.object_node(self.shared_len.checked_add(id)?),
            })
        };
        // What each section's search said about the alias (`None`: nothing).
        let mut aliases: [Option<Option<u32>>; 3] = [None; 3];
        for (si, slot) in aliases.iter_mut().enumerate() {
            let (plain, typed) = self.sections[si].lookup_pair(lo, hi);
            let (mine, other) = if term_is_plain {
                (Some(plain), typed)
            } else {
                (typed, Some(plain))
            };
            let mine = match mine {
                Some(found) => found,
                None => self.sections[si].id(term),
            };
            if let Some(id) = mine {
                return node(si, id);
            }
            *slot = other;
        }
        for (si, known) in aliases.into_iter().enumerate() {
            let found = match known {
                Some(found) => found,
                None => self.sections[si].id(alias),
            };
            if let Some(id) = found {
                return node(si, id);
            }
        }
        None
    }

    #[cfg(test)]
    fn node_of_term_each(&self, term: &str) -> Option<NodeId> {
        u32::try_from(self.node_of_term_each_u64(term)?).ok()
    }

    /// [`node_of_term`](Self::node_of_term), each spelling looked up on its
    /// own: the byte order, and every term that is not a string literal.
    fn node_of_term_each_u64(&self, term: &str) -> Option<u64> {
        let exact = |t: &str| {
            if let Some(sid) = self.subject_id_exact_u64(t) {
                return Some(self.subject_id_to_node_u64(sid));
            }
            let oid = self
                .shared_len_u64
                .checked_add(self.object_only_id_exact_u64(t)?)?;
            Some(self.object_id_to_node_u64(oid))
        };
        exact(term).or_else(|| exact(&crate::terms::string_literal_alias(term)?))
    }

    /// Where a node sorts for `ORDER BY` without being decoded: its section
    /// (0 shared, 1 subject-only, 2 object-only) and its id in that section,
    /// when the dictionary is in the SPARQL order and the id is in an
    /// order-exact group (blank node, IRI, text literal, quoted triple). Two
    /// nodes of the **same** section compare as their local ids do; nodes of
    /// two sections, and a node that is `None` here (a typed literal: numbers
    /// sort by value), have to be decoded and compared as terms.
    pub fn order_slot(&self, node: NodeId) -> Option<(u8, u32)> {
        let (si, local) = self.order_slot_u64(node as u64)?;
        Some((si, u32::try_from(local).ok()?))
    }

    /// 64-bit twin of [`Self::order_slot`].
    pub fn order_slot_u64(&self, node: u64) -> Option<(u8, u64)> {
        let (si, local) = self.node_section_id_u64(node)?;
        self.sections[si]
            .groups()?
            .is_exact_u64(local)
            .then_some((si as u8, local))
    }

    /// The terms of section `si` (0 shared, 1 subject-only, 2 object-only, 3
    /// predicates) by group, for a SPARQL-ordered dictionary: where the literals
    /// and the quoted triples are.
    pub fn section_groups(&self, si: usize) -> Option<crate::term_order::GroupCounts> {
        self.sections.get(si)?.groups()
    }

    /// How many terms of section `si` sort before `term` in the section's own
    /// order (0 shared, 1 subject-only, 2 object-only, 3 predicates): the
    /// section-local ids `1..=n` are the smaller ones. One chunk is read (the
    /// one `term` routes to). It places a decoded term among the ids of another
    /// section without decoding any of them. `None` if that chunk cannot be read.
    pub fn rank_in_section(&self, si: usize, term: &str) -> Option<u32> {
        u32::try_from(self.rank_in_section_u64(si, term)?).ok()
    }

    /// 64-bit twin of [`Self::rank_in_section`].
    pub fn rank_in_section_u64(&self, si: usize, term: &str) -> Option<u64> {
        let sec = self.sections.get(si)?;
        if si < 3 && sec.has_elided() {
            return sec.rank_via_u64(term, &|id| self.node_section_term_u64(si, id));
        }
        sec.rank_via_u64(term, &|id| sec.term_u64(id))
    }

    /// The nodes that are quoted triples whose token starts with `prefix`
    /// (`<<<s> <p> ` for the triples about `s` and `p`), or `None` when that
    /// cannot be said: more than `cap` of them, a chunk that cannot be read,
    /// a dictionary with an edit overlay (its new terms are not in the
    /// sections' order), or a prefix that is not the start of a triple token.
    ///
    /// Quoted triples sort by their token, bytewise, in both term orders
    /// ([`TermOrder`]: the whole token in the byte order of `0x05` to `0x07`,
    /// group 4 by token in the SPARQL order of `0x08`), so the triples that
    /// share a prefix are one run of ids in each of the three node sections.
    /// The run's ends are found like any term's rank: two chunk reads per
    /// section, whatever the dictionary holds.
    pub fn quoted_triples_with_prefix(&self, prefix: &str, cap: usize) -> Option<Vec<NodeId>> {
        if self.overlay.is_some() || !prefix.starts_with("<<") {
            return None;
        }
        // Tokens that start with `prefix` sort between these two: both are
        // triple tokens, and the character after the prefix is below U+10FFFF
        // and above NUL in every stored one.
        let lo_probe = format!("{prefix}\u{0}>>");
        let hi_probe = format!("{prefix}\u{10FFFF}>>");
        let (shared, subject_only) = (self.shared_len, self.subject_only_count());
        let mut out: Vec<NodeId> = Vec::new();
        for (si, first_node) in [
            (0usize, 0u32),
            (1, shared),
            (2, shared.checked_add(subject_only)?),
        ] {
            let lo = self.rank_in_section(si, &lo_probe)?;
            let hi = self.rank_in_section(si, &hi_probe)?;
            if hi < lo || out.len() + (hi - lo) as usize > cap {
                return None;
            }
            // Section-local ids `lo + 1 ..= hi`, numbered from 1.
            out.extend((lo..hi).map(|k| first_node + k));
        }
        Some(out)
    }

    /// [`Self::order_slot`] for a predicate id: always section 3.
    pub fn predicate_order_slot(&self, pid: PredicateId) -> Option<(u8, u32)> {
        let (si, local) = self.predicate_order_slot_u64(pid as u64)?;
        Some((si, u32::try_from(local).ok()?))
    }

    /// 64-bit twin of [`Self::predicate_order_slot`].
    pub fn predicate_order_slot_u64(&self, pid: u64) -> Option<(u8, u64)> {
        if self.overlay.is_some() && pid > self.predicate_count_u64() {
            return None; // an edit's predicate: compared as a term
        }
        self.sections[3]
            .groups()?
            .is_exact_u64(pid)
            .then_some((3, pid))
    }

    /// Subject-role ID of a node, or `None` if the node never appears as a
    /// subject (an object-only term).
    pub fn node_as_subject_id(&self, node: NodeId) -> Option<SubjectId> {
        u32::try_from(self.node_as_subject_id_u64(node as u64)?).ok()
    }

    /// 64-bit subject-role ID (`1..=S+Su`) of a unified node ID, or `None` if object-only.
    pub fn node_as_subject_id_u64(&self, node: u64) -> Option<u64> {
        if node
            < self
                .shared_len_u64
                .saturating_add(self.subject_only_count_u64())
        {
            node.checked_add(1)
        } else {
            let node32 = u32::try_from(node).ok()?;
            self.overlay
                .as_ref()?
                .node_subject_id(self, node32)
                .map(|s| s as u64)
        }
    }

    /// Object-role ID of a node, or `None` if the node never appears as an
    /// object (a subject-only term).
    pub fn node_as_object_id(&self, node: NodeId) -> Option<ObjectId> {
        u32::try_from(self.node_as_object_id_u64(node as u64)?).ok()
    }

    /// 64-bit object-role ID (`1..=S+Oo`) of a unified node ID, or `None` if subject-only.
    pub fn node_as_object_id_u64(&self, node: u64) -> Option<u64> {
        if let Some(ov) = &self.overlay {
            if let Ok(node32) = u32::try_from(node) {
                if let Some(oid) = ov.node_as_object_id(self, node32) {
                    return Some(oid as u64);
                }
            }
            if node >= self.base_node_count_u64() {
                return None;
            }
        }
        let (s, su) = (self.shared_len_u64, self.subject_only_count_u64());
        if node < s {
            Some(node + 1) // shared
        } else if node >= s.saturating_add(su) && node < self.base_node_count_u64() {
            Some(node.checked_add(1)? - su) // object-only
        } else {
            None // subject-only or out of range
        }
    }

    // --- term -> id -------------------------------------------------------

    /// Subject-role ID for `term`: shared `1..=S`, else subject-only `S+1..`.
    ///
    /// A string literal that is not found under its own spelling is looked up
    /// under the other (`"x"` ↔ `"x"^^xsd:string`): RDF 1.1 makes them one
    /// term, ingest keeps only the plain one, and a file built before it did
    /// may hold the typed one. The second lookup runs only on a miss, and the
    /// two spellings sort side by side, so it reads no further chunk.
    pub fn subject_id(&self, term: &str) -> Option<SubjectId> {
        u32::try_from(self.subject_id_u64(term)?).ok()
    }

    /// 64-bit twin of [`Self::subject_id`].
    pub fn subject_id_u64(&self, term: &str) -> Option<u64> {
        self.base_subject_id_u64(term).or_else(|| {
            self.overlay
                .as_ref()?
                .subject_id(self, term)
                .map(|s| s as u64)
        })
    }

    /// Object-role ID for `term`, with the same string-literal fallback as
    /// [`Self::subject_id`].
    pub fn object_id(&self, term: &str) -> Option<ObjectId> {
        u32::try_from(self.object_id_u64(term)?).ok()
    }

    /// 64-bit twin of [`Self::object_id`].
    pub fn object_id_u64(&self, term: &str) -> Option<u64> {
        self.base_object_id_u64(term).or_else(|| {
            self.overlay
                .as_ref()?
                .object_id(self, term)
                .map(|o| o as u64)
        })
    }

    /// [`predicate_id`](Self::predicate_id) in the file's own dictionary.
    pub(crate) fn base_predicate_id(&self, term: &str) -> Option<PredicateId> {
        self.sections[3].id(term)
    }

    /// [`subject_id`](Self::subject_id) in the file's own dictionary.
    pub(crate) fn base_subject_id(&self, term: &str) -> Option<SubjectId> {
        u32::try_from(self.base_subject_id_u64(term)?).ok()
    }

    pub(crate) fn base_subject_id_u64(&self, term: &str) -> Option<u64> {
        self.subject_id_exact_u64(term)
            .or_else(|| self.subject_id_exact_u64(&crate::terms::string_literal_alias(term)?))
    }

    /// [`object_id`](Self::object_id) in the file's own dictionary.
    pub(crate) fn base_object_id(&self, term: &str) -> Option<ObjectId> {
        u32::try_from(self.base_object_id_u64(term)?).ok()
    }

    pub(crate) fn base_object_id_u64(&self, term: &str) -> Option<u64> {
        self.object_id_exact_u64(term)
            .or_else(|| self.object_id_exact_u64(&crate::terms::string_literal_alias(term)?))
            // a constant that is no term of the file may be a value the file seals
            .or_else(|| self.sealed_object_id(term).map(u64::from))
    }

    fn lookup_node_section_u64(&self, si: usize, term: &str) -> Option<u64> {
        match self.sections.get(si)?.lookup_u64(term) {
            crate::dict::Lookup64::Found(id) => Some(id),
            crate::dict::Lookup64::Absent => None,
            crate::dict::Lookup64::Elided { first, last } => {
                if let Some(tt) = &self.triple_terms {
                    if let Some(id) = tt.lookup_in_section(self, si, term, first, last) {
                        return Some(id);
                    }
                }
                if si == 1 {
                    let first32 = u32::try_from(first).ok()?;
                    let last32 = u32::try_from(last).ok()?;
                    return self
                        .derived
                        .as_ref()?
                        .lookup(self, term, first32, last32)
                        .map(|id| id as u64);
                }
                None
            }
        }
    }

    /// Exact byte-for-byte lookup of `term` in the three base node sections
    /// (`0..base_node_count`), without string-literal alias substitution or
    /// overlay terms.
    pub(crate) fn exact_base_node_u64(&self, term: &str) -> Option<u64> {
        if let Some(id) = self.lookup_node_section_u64(0, term) {
            return Some(self.subject_id_to_node_u64(id));
        }
        if let Some(id) = self.lookup_node_section_u64(1, term) {
            return Some(self.subject_id_to_node_u64(self.shared_len_u64.checked_add(id)?));
        }
        let id = self.lookup_node_section_u64(2, term)?;
        Some(self.object_id_to_node_u64(self.shared_len_u64.checked_add(id)?))
    }

    fn subject_id_exact_u64(&self, term: &str) -> Option<u64> {
        if let Some(id) = self.lookup_node_section_u64(0, term) {
            return Some(id);
        }
        self.lookup_node_section_u64(1, term)
            .and_then(|id| self.shared_len_u64.checked_add(id))
    }

    fn object_only_id_exact_u64(&self, term: &str) -> Option<u64> {
        self.lookup_node_section_u64(2, term)
    }

    /// Object-role ID for `term`: shared `1..=S`, else object-only `S+1..`.
    pub(crate) fn object_id_exact(&self, term: &str) -> Option<ObjectId> {
        u32::try_from(self.object_id_exact_u64(term)?).ok()
    }

    pub(crate) fn object_id_exact_u64(&self, term: &str) -> Option<u64> {
        if let Some(id) = self.lookup_node_section_u64(0, term) {
            return Some(id);
        }
        self.object_only_id_exact_u64(term)
            .and_then(|id| self.shared_len_u64.checked_add(id))
    }

    /// Predicate ID for `term` (independent space).
    pub fn predicate_id(&self, term: &str) -> Option<PredicateId> {
        u32::try_from(self.predicate_id_u64(term)?).ok()
    }

    /// 64-bit twin of [`Self::predicate_id`].
    pub fn predicate_id_u64(&self, term: &str) -> Option<u64> {
        let found = self.sections[3].id_u64(term);
        match &self.overlay {
            Some(ov) if found.is_none() => ov.predicate_id(term).map(|p| p as u64),
            _ => found,
        }
    }

    // --- id -> term -------------------------------------------------------

    fn node_section_term_u64(&self, si: usize, local: u64) -> Option<String> {
        if let Some(t) = self.sections.get(si)?.term_u64(local) {
            return Some(t);
        }
        if !self.sections.get(si)?.id_is_elided_u64(local) {
            return None;
        }
        if let Some(tt) = &self.triple_terms {
            if let Some(t) = tt.term_in_section(self, si, local) {
                return Some(t);
            }
        }
        if si == 1 {
            if let Some(d) = &self.derived {
                return u32::try_from(local).ok().and_then(|l| d.term(self, l));
            }
        }
        None
    }

    pub fn subject_term(&self, id: SubjectId) -> Option<String> {
        self.subject_term_u64(id as u64)
    }

    /// 64-bit twin of [`Self::subject_term`].
    pub fn subject_term_u64(&self, id: u64) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if id
                > self
                    .shared_len_u64
                    .saturating_add(self.subject_only_count_u64())
            {
                return u32::try_from(id.saturating_sub(1))
                    .ok()
                    .and_then(|n| ov.node_term(self, n));
            }
        }
        if id <= self.shared_len_u64 {
            self.node_section_term_u64(0, id)
        } else {
            self.node_section_term_u64(1, id - self.shared_len_u64)
        }
    }

    pub fn object_term(&self, id: ObjectId) -> Option<String> {
        self.object_term_u64(id as u64)
    }

    /// 64-bit twin of [`Self::object_term`].
    pub fn object_term_u64(&self, id: u64) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if let Ok(id32) = u32::try_from(id) {
                if let Some(node) = ov.object_node(id32) {
                    return self.node_term(node);
                }
            }
        }
        let t = if id <= self.shared_len_u64 {
            self.node_section_term_u64(0, id)
        } else {
            self.node_section_term_u64(2, id - self.shared_len_u64)
        };
        if self.blobs.is_some() {
            return t.map(|t| self.expand_blob(t));
        }
        t
    }

    pub fn predicate_term(&self, id: PredicateId) -> Option<String> {
        self.predicate_term_u64(id as u64)
    }

    /// 64-bit twin of [`Self::predicate_term`].
    pub fn predicate_term_u64(&self, id: u64) -> Option<String> {
        if let Some(ov) = &self.overlay {
            if id > self.predicate_count_u64() {
                return u32::try_from(id)
                    .ok()
                    .and_then(|p| ov.predicate_term(self, p));
            }
        }
        self.sections[3].term_u64(id)
    }

    /// Encode a `(s, p, o)` term triple to its `(subject_id, predicate_id,
    /// object_id)`. `None` if any term is unknown.
    pub fn encode(&self, s: &str, p: &str, o: &str) -> Option<(SubjectId, PredicateId, ObjectId)> {
        Some((
            self.subject_id(s)?,
            self.predicate_id(p)?,
            self.object_id(o)?,
        ))
    }

    /// Resolve a window of `(subject_id, predicate_id, object_id)` triples in
    /// **chunk order** and emit each fully-resolved row through `emit` in the
    /// window's **original order**.
    ///
    /// This is the batch twin of resolving each row with
    /// [`subject_term`](Self::subject_term) /
    /// [`predicate_term`](Self::predicate_term) /
    /// [`object_term`](Self::object_term) and emitting on `(Some, Some, Some)`
    /// — the exact thing it replaces inside `Rete::dump_filtered_each`. A row is
    /// emitted only when all three of its terms resolve, and the bytes of each
    /// term are identical to the per-row path, so the dump stays
    /// byte-for-byte the same.
    ///
    /// What changes is *how* the terms are decoded. Each row contributes three
    /// jobs to the section that owns its id (shared/subject-only for the
    /// subject, predicates for the predicate, shared/object-only for the
    /// object); each section then resolves its jobs in one chunk-ordered,
    /// single-pass walk ([`ChunkedSection::resolve_into`]). A window whose
    /// object ids scatter across the object-only section therefore touches each
    /// chunk once — one faulted body, one forward walk — instead of the
    /// scattered re-faults and per-row re-walks the row-order path performed.
    ///
    /// `w` carries the per-window scratch buffers so back-to-back windows cost
    /// no allocation beyond growth.
    ///
    /// [`ChunkedSection::resolve_into`]: crate::dict::ChunkedSection::resolve_into
    pub fn resolve_window(
        &self,
        ids: &[(SubjectId, PredicateId, ObjectId)],
        w: &mut WindowResolver,
        mut emit: impl FnMut(&str, &str, &str),
    ) {
        for j in &mut w.jobs {
            j.clear();
        }
        w.out.clear();
        w.out.resize(ids.len() * 3, None);
        if self.overlay.is_some() {
            // A window holding a local edit's term: decode each id on its own
            // (the routing below knows only the file's sections).
            let (subjects, objects, preds) = (
                self.shared_len.saturating_add(self.subject_only_count()),
                self.shared_len.saturating_add(self.object_only_count()),
                self.predicate_count(),
            );
            if ids
                .iter()
                .any(|&(s, p, o)| s > subjects || p > preds || o > objects)
            {
                for &(s, p, o) in ids {
                    if let (Some(s), Some(p), Some(o)) = (
                        self.subject_term(s),
                        self.predicate_term(p),
                        self.object_term(o),
                    ) {
                        emit(&s, &p, &o);
                    }
                }
                return;
            }
        }
        for (i, &(s, p, o)) in ids.iter().enumerate() {
            // Subject role: shared (section 0) if `id <= S`, else subject-only
            // (section 1) with the shared block subtracted — the exact routing
            // of `subject_term`.
            if s <= self.shared_len {
                w.jobs[0].push((s, i * 3));
            } else {
                w.jobs[1].push((s - self.shared_len, i * 3));
            }
            // Predicate role: its own section (3).
            w.jobs[3].push((p, i * 3 + 1));
            // Object role: shared (section 0) if `id <= S`, else object-only
            // (section 2) — the exact routing of `object_term`.
            if o <= self.shared_len {
                w.jobs[0].push((o, i * 3 + 2));
            } else {
                w.jobs[2].push((o - self.shared_len, i * 3 + 2));
            }
        }
        for si in 0..4 {
            self.sections[si].resolve_into(&mut w.jobs[si], &mut w.out);
        }
        for si in 0..3 {
            self.fill_elided_section(si, &w.jobs[si], &mut w.out);
        }
        for i in 0..ids.len() {
            if let (Some(s), Some(p), Some(o)) =
                (&w.out[i * 3], &w.out[i * 3 + 1], &w.out[i * 3 + 2])
            {
                emit(s, p, o);
            }
        }
    }

    /// The four serialized sections (header + body each), for the file writer.
    pub fn sections(&self) -> [Vec<u8>; 4] {
        [
            self.sections[0].raw_section_bytes(),
            self.sections[1].raw_section_bytes(),
            self.sections[2].raw_section_bytes(),
            self.sections[3].raw_section_bytes(),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dict() -> Dictionary {
        let mut b = DictionaryBuilder::new();
        // Alice knows Bob; Bob knows Carol. So Bob is both subject and object
        // (shared); Alice is subject-only; Carol is object-only.
        b.observe("Alice", "knows", "Bob");
        b.observe("Bob", "knows", "Carol");
        b.build()
    }

    /// A string literal is found under either spelling, wherever each is
    /// stored, exactly as two separate lookups find it. The dictionary holds
    /// plain, typed and both, in every role, with language-tagged and other
    /// neighbours, and enough of them that pairs fall on run boundaries.
    #[test]
    fn a_string_literal_is_found_under_either_spelling_in_one_search() {
        const XS: &str = "^^<http://www.w3.org/2001/XMLSchema#string>";
        let mut b = DictionaryBuilder::new();
        let mut asked: Vec<String> = Vec::new();
        for i in 0..600u32 {
            let lex = format!("w{:03}", (i * 7) % 600);
            let plain = format!("\"{lex}\"");
            let typed = format!("\"{lex}\"{XS}");
            // Which spellings are stored, and in which role.
            let stored: Vec<&String> = match i % 5 {
                0 => vec![&plain],
                1 => vec![&typed],
                2 => vec![&plain, &typed],
                3 => vec![],
                _ => vec![&typed, &plain],
            };
            for (k, t) in stored.into_iter().enumerate() {
                match (i / 5 + k as u32) % 3 {
                    0 => b.observe(t, "<p>", "<o>"),
                    1 => b.observe("<s>", "<p>", t),
                    _ => {
                        b.observe(t, "<p>", "<o>");
                        b.observe("<s>", "<q>", t);
                    }
                }
            }
            if i % 4 == 0 {
                b.observe("<s>", "<p>", &format!("\"{lex}\"@en"));
            }
            if i % 9 == 0 {
                b.observe(
                    "<s>",
                    "<p>",
                    &format!("\"{lex}\"^^<http://www.w3.org/2001/XMLSchema#token>"),
                );
            }
            asked.push(plain);
            asked.push(typed);
        }
        let d = b.build();
        assert_eq!(d.order(), TermOrder::Sparql);
        let mut found = 0;
        for t in &asked {
            let got = d.node_of_term(t);
            assert_eq!(got, d.node_of_term_each(t), "{t}");
            found += usize::from(got.is_some());
        }
        // Four in five lexical forms are stored under some spelling.
        assert_eq!(found, 2 * 480);
        // A spelling that is stored is found as itself, not as its alias.
        for t in &asked {
            if let Some(n) = d.node_of_term(t) {
                let back = d.node_term(n).unwrap();
                let other = crate::terms::string_literal_alias(t).unwrap();
                assert!(back == *t || back == other, "{t} -> {back}");
                if d.node_of_term_each(t).is_some() && back != *t {
                    assert_eq!(
                        d.sections.iter().take(3).find_map(|sec| sec.id(t)),
                        None,
                        "{t} is stored, yet its alias was returned"
                    );
                }
            }
        }
    }

    /// The streaming walk hands over exactly what `object_terms` resolves,
    /// shared and object-only ids alike, in slot order for ascending ids, and
    /// skips an id with no term. The object-only literals are short, long,
    /// short, the layout whose long middle a slice sized from its ends missed.
    #[test]
    fn for_each_object_term_streams_what_object_terms_resolves() {
        let mut b = DictionaryBuilder::new();
        for i in 0..300u32 {
            b.observe(&format!("<s{i}>"), "<p>", &format!("<s{}>", i + 1));
            let lit = match i {
                100..=199 => format!("\"{}\"", "x".repeat(20_000 + i as usize)),
                _ => format!("\"short {i}\""),
            };
            b.observe(&format!("<s{i}>"), "<q>", &lit);
        }
        let d = b.build();
        let n = d.shared_count() + d.object_only_count();
        // 0 and n + 1 have no term.
        let ids: Vec<u32> = (0..=n + 1).collect();
        let want = d.object_terms(&ids);
        let mut got: Vec<(usize, String)> = Vec::new();
        d.for_each_object_term(&ids, &mut |slot, t| got.push((slot, t.to_string())));
        let want: Vec<(usize, String)> = want
            .into_iter()
            .enumerate()
            .filter_map(|(slot, t)| t.map(|t| (slot, t)))
            .collect();
        assert_eq!(got.len(), n as usize);
        assert_eq!(got, want);
        assert!(got.iter().any(|(_, t)| t.len() > 20_000));
    }

    #[test]
    fn shared_term_has_same_id_in_both_roles() {
        let d = dict();
        assert_eq!(d.shared_count(), 1); // just "Bob"
        let sid = d.subject_id("Bob").unwrap();
        let oid = d.object_id("Bob").unwrap();
        assert_eq!(sid, oid, "shared term must share its ID across roles");
        assert_eq!(sid, 1, "shared terms get the lowest IDs");
    }

    #[test]
    fn role_specific_terms_round_trip() {
        let d = dict();
        // subject-only Alice
        let a = d.subject_id("Alice").unwrap();
        assert!(a > d.shared_count());
        assert_eq!(d.subject_term(a).as_deref(), Some("Alice"));
        // object-only Carol
        let c = d.object_id("Carol").unwrap();
        assert!(c > d.shared_count());
        assert_eq!(d.object_term(c).as_deref(), Some("Carol"));
        // predicate
        let k = d.predicate_id("knows").unwrap();
        assert_eq!(d.predicate_term(k).as_deref(), Some("knows"));
        // Alice never appears as object, Carol never as subject.
        assert_eq!(d.object_id("Alice"), None);
        assert_eq!(d.subject_id("Carol"), None);
    }

    #[test]
    fn encode_full_triples() {
        let d = dict();
        let t1 = d.encode("Alice", "knows", "Bob").unwrap();
        let t2 = d.encode("Bob", "knows", "Carol").unwrap();
        // Bob is object in t1 and subject in t2 — same ID both times.
        assert_eq!(t1.2, t2.0);
        assert!(d.encode("Nobody", "knows", "Bob").is_none());
    }
}
