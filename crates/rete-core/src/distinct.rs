//! **Exact distinct counts in bounded memory**: how many different strings were
//! added, however many there are. `rete validate` counts the named graphs of an
//! input with it.
//!
//! The strings go into a set. While the set stays under its share of the
//! budget the answer comes from the set alone and nothing touches the disk.
//! When it is full it is emptied into an external sort ([`crate::extsort`]),
//! which spills sorted, deduplicated runs to a directory of its own and merges
//! them at the end, so the count is exact whatever the number of distinct
//! strings, and memory stays at the budget.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::HashSet;
use std::path::PathBuf;

use crate::extsort::ExtSorter;

/// Counts distinct strings within a memory budget. See the [module](self).
pub struct DistinctCounter {
    set: HashSet<String>,
    set_bytes: usize,
    /// The set is emptied into the sort once it holds this many bytes.
    set_cap: usize,
    run_bytes: usize,
    /// Where spill files go: a directory created inside this one on the first
    /// spill and removed when the counter is finished or dropped.
    tmp_parent: PathBuf,
    spill_dir: Option<PathBuf>,
    sorter: Option<ExtSorter<String>>,
    /// The last string seen: a run of the same name costs one comparison.
    last: String,
    spilled_runs: bool,
}

impl DistinctCounter {
    /// A counter that holds at most about `budget_bytes` and spills under
    /// `tmp_parent` when it must.
    pub fn new(budget_bytes: usize, tmp_parent: PathBuf) -> Self {
        DistinctCounter {
            set: HashSet::new(),
            set_bytes: 0,
            set_cap: (budget_bytes / 4).max(1 << 16),
            run_bytes: (budget_bytes / 2).max(1 << 16),
            tmp_parent,
            spill_dir: None,
            sorter: None,
            last: String::new(),
            spilled_runs: false,
        }
    }

    /// Add one string.
    pub fn add(&mut self, s: &str) -> std::io::Result<()> {
        if s == self.last {
            return Ok(());
        }
        self.last.clear();
        self.last.push_str(s);
        if self.set.contains(s) {
            return Ok(());
        }
        self.set_bytes += s.len() + 56;
        self.set.insert(s.to_string());
        if self.set_bytes >= self.set_cap {
            self.flush_set()?;
        }
        Ok(())
    }

    /// Whether the count has gone to disk (the set filled at least once).
    pub fn spilled(&self) -> bool {
        self.spilled_runs
    }

    fn flush_set(&mut self) -> std::io::Result<()> {
        if self.sorter.is_none() {
            let dir = self.tmp_parent.join(format!(
                "rete-validate-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&dir)?;
            let sorter = ExtSorter::new(&dir, "distinct", self.run_bytes);
            self.spill_dir = Some(dir);
            self.sorter = Some(sorter);
        }
        let sorter = self.sorter.as_mut().expect("sorter was just created");
        for s in self.set.drain() {
            sorter.push(s)?;
        }
        self.set_bytes = 0;
        self.spilled_runs = true;
        Ok(())
    }

    /// How many different strings were added.
    pub fn finish(mut self) -> std::io::Result<u64> {
        if self.sorter.is_none() {
            return Ok(self.set.len() as u64);
        }
        self.flush_set()?;
        let taken = self.sorter.take().expect("sorter exists");
        let mut sorted = taken.finish()?;
        let mut n = 0u64;
        while sorted.next_record()?.is_some() {
            n += 1;
        }
        Ok(n)
    }
}

impl Drop for DistinctCounter {
    fn drop(&mut self) {
        self.sorter = None;
        if let Some(dir) = self.spill_dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "rete-distinct-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn in_memory_count_touches_no_disk() {
        let t = tmp();
        let mut c = DistinctCounter::new(1 << 24, t.clone());
        for i in 0..1000 {
            c.add(&format!("g{}", i % 10)).unwrap();
        }
        assert!(!c.spilled());
        assert_eq!(c.finish().unwrap(), 10);
        assert_eq!(std::fs::read_dir(&t).unwrap().count(), 0);
    }

    #[test]
    fn spilled_count_is_exact_and_cleans_up() {
        let t = tmp();
        // A 64 KiB budget fills the set after a few hundred names.
        crate::extsort::TEST_RUN_BYTES.with(|c| c.set(Some(4096)));
        let mut c = DistinctCounter::new(1 << 16, t.clone());
        for round in 0..4 {
            for i in 0..20_000 {
                // Each round repeats the same 20k names and adds 100 new ones.
                c.add(&format!("http://example.org/graph/{i}")).unwrap();
                if i % 200 == 0 {
                    c.add(&format!("http://example.org/new/{round}/{i}"))
                        .unwrap();
                }
            }
        }
        assert!(c.spilled());
        let expect = 20_000 + 4 * 100;
        assert_eq!(c.finish().unwrap(), expect);
        crate::extsort::TEST_RUN_BYTES.with(|c| c.set(None));
        assert_eq!(std::fs::read_dir(&t).unwrap().count(), 0);
    }

    #[test]
    fn empty_counts_zero() {
        let c = DistinctCounter::new(1 << 20, tmp());
        assert_eq!(c.finish().unwrap(), 0);
    }
}
