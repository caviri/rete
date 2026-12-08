//! The global allocator of the **threaded** engine: small blocks from per-slot
//! free lists, everything else from the system allocator.
//!
//! Why it exists. With `+atomics` the wasm32 system allocator (dlmalloc) is one
//! global lock, taken with `memory.atomic.wait32` when contended. A grouped
//! query allocates a couple of small blocks per row (measured: 2.0 million
//! allocations for a `COUNT` over a million rows, 4.3 million for `SUM`/`AVG`,
//! 9.4 million for a three-pattern join), so a second thread did not share the
//! work, it queued for the lock: the same query took 124 ms on one thread, 219 on
//! two and 812 on four (bytes in memory). Giving the small blocks their own lists (this file) took
//! those to 100, 45 and 51 ms. See `docs/parallel-browser.md`.
//!
//! How it works.
//! - A request of at most [`MAX_SMALL`] bytes (alignment at most 16) is rounded up
//!   to a multiple of 16 and served from one of [`SLOTS`] slots. A slot is a
//!   spin lock with a free list per size class. The slot is picked from the address
//!   of a local variable, which lies in the calling thread's own stack, so a
//!   thread keeps hitting its own slot and two threads rarely share one. (There
//!   is no thread-local to read: wasm-bindgen allocates a thread's TLS block with
//!   the global allocator before that thread has one.) Any slot is correct for any
//!   thread, since every slot is locked; the choice only decides who contends.
//! - A block that is freed goes on the list of the slot of the thread that frees
//!   it, which is often not the slot that allocated it (a worker builds a row, the
//!   calling thread drops it). A slot keeps, per size class, a current list and at
//!   most one full batch of `SPILL` blocks. When a second batch fills, the older
//!   one goes to a shared stack of the class, which holds at most `SHARED_CAP`
//!   batches; past that the batch goes back to the system allocator, block by
//!   block, so a burst of small blocks does not stay small blocks for good. A
//!   slot that runs dry takes its spare batch, else one from the shared stack,
//!   else asks the system allocator for one block. Without the shared stack,
//!   memory would grow with every query by what one side allocates and the other
//!   frees. A batch is linked through its last block, which also says where the
//!   batch begins, so taking and giving one is a few stores under one lock.
//! - Larger blocks, and anything aligned beyond 16, go to the system allocator.
//!   Which of the two owns a block is decided by its layout, which the caller
//!   gives back unchanged on `dealloc`.
//!
//! What it keeps is bounded: at most `2 * SPILL` freed blocks per class in a slot
//! (a thread uses about one slot) and `SHARED_CAP * SPILL` per class on the shared
//! stack. The peak is measured in the bench (`heapEndMB`) next to the system
//! allocator's.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, Ordering};

/// Largest block served from the free lists, in bytes.
const MAX_SMALL: usize = 512;
const GRAIN: usize = 16;
const CLASSES: usize = MAX_SMALL / GRAIN;
/// Slots, and the stack-address granularity that picks one (1 MiB).
const SLOTS: usize = 64;
const SLOT_SHIFT: u32 = 20;
/// Batches the shared stack of one class keeps; a batch past that is given back to
/// the system allocator, which can reuse the memory for any size.
const SHARED_CAP: usize = 8;
/// The size of a batch moved between a slot and the shared stack of its class.
const SPILL: usize = 256;

/// A freed block. Its first word links the list. The last block of a batch on
/// the shared stack uses both words: `next` is the last block of the next batch
/// down, `batch_head` the first block of its own. (`GRAIN` bytes hold two words
/// on every target.)
#[repr(C)]
struct Node {
    next: *mut Node,
    batch_head: *mut Node,
}

/// What a slot holds for one size class: the list being filled and drained
/// (`head`, its oldest block `tail`, `len`), and one complete batch (`spare_head`
/// to `spare_tail`, `SPILL` blocks) kept back.
#[derive(Clone, Copy)]
struct List {
    head: *mut Node,
    tail: *mut Node,
    len: usize,
    spare_head: *mut Node,
    spare_tail: *mut Node,
}

const EMPTY_LIST: List = List {
    head: std::ptr::null_mut(),
    tail: std::ptr::null_mut(),
    len: 0,
    spare_head: std::ptr::null_mut(),
    spare_tail: std::ptr::null_mut(),
};

struct SlotData {
    free: [List; CLASSES],
}

struct Slot {
    lock: AtomicBool,
    data: UnsafeCell<SlotData>,
}

// SAFETY: `data` is touched only with `lock` held.
unsafe impl Sync for Slot {}

#[allow(clippy::declare_interior_mutable_const)]
const NEW_SLOT: Slot = Slot {
    lock: AtomicBool::new(false),
    data: UnsafeCell::new(SlotData {
        free: [EMPTY_LIST; CLASSES],
    }),
};

/// Batches of freed blocks that slots handed over, one stack per class (each
/// entry is the last block of the top batch, see [`Node`]).
struct Shared {
    lock: AtomicBool,
    tops: UnsafeCell<[*mut Node; CLASSES]>,
    batches: UnsafeCell<[usize; CLASSES]>,
}

// SAFETY: `tops` is touched only with `lock` held.
unsafe impl Sync for Shared {}

/// The allocator: see the module documentation.
pub struct SlotAlloc {
    slots: [Slot; SLOTS],
    shared: Shared,
}

// SAFETY: the raw pointers inside point into memory the allocator owns; every
// access is under a lock.
unsafe impl Send for SlotAlloc {}

impl SlotAlloc {
    pub const fn new() -> Self {
        Self {
            slots: [NEW_SLOT; SLOTS],
            shared: Shared {
                lock: AtomicBool::new(false),
                tops: UnsafeCell::new([std::ptr::null_mut(); CLASSES]),
                batches: UnsafeCell::new([0; CLASSES]),
            },
        }
    }

    #[inline(always)]
    fn small(layout: &Layout) -> bool {
        layout.size() <= MAX_SMALL && layout.align() <= GRAIN
    }

    /// What the system allocator is asked for, and given back, for a class.
    #[inline(always)]
    fn block_layout(class: usize) -> Layout {
        // SAFETY: a nonzero multiple of 16 and a power of two alignment.
        unsafe { Layout::from_size_align_unchecked((class + 1) * GRAIN, GRAIN) }
    }

    #[inline(always)]
    fn class(size: usize) -> usize {
        size.max(1).div_ceil(GRAIN) - 1
    }

    /// The slot of the calling thread: by where its stack is.
    #[inline(always)]
    fn slot(&self) -> &Slot {
        let marker = 0u8;
        let at = std::ptr::addr_of!(marker) as usize;
        &self.slots[(at >> SLOT_SHIFT) % SLOTS]
    }
}

impl Default for SlotAlloc {
    fn default() -> Self {
        Self::new()
    }
}

#[inline(always)]
fn lock(flag: &AtomicBool) {
    while flag
        .compare_exchange_weak(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        std::hint::spin_loop();
    }
}

#[inline(always)]
fn unlock(flag: &AtomicBool) {
    flag.store(false, Ordering::Release);
}

// SAFETY: every block handed out is at least `GRAIN` bytes, aligned to 16 and
// not in any list; a block is on one list or none; large or over-aligned
// requests are the system allocator's, on the way in and on the way out.
unsafe impl GlobalAlloc for SlotAlloc {
    #[inline]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if !Self::small(&layout) {
            return System.alloc(layout);
        }
        let class = Self::class(layout.size());
        let slot = self.slot();
        lock(&slot.lock);
        let data = &mut *slot.data.get();
        let list = &mut data.free[class];
        if list.head.is_null() {
            if !list.spare_head.is_null() {
                list.head = std::mem::replace(&mut list.spare_head, std::ptr::null_mut());
                list.tail = std::mem::replace(&mut list.spare_tail, std::ptr::null_mut());
                list.len = SPILL;
            } else {
                // Dry: take a batch other slots handed over.
                lock(&self.shared.lock);
                let top = &mut (*self.shared.tops.get())[class];
                let last = *top;
                if !last.is_null() {
                    *top = (*last).next;
                    (*self.shared.batches.get())[class] -= 1;
                }
                unlock(&self.shared.lock);
                if !last.is_null() {
                    list.head = (*last).batch_head;
                    list.tail = last;
                    list.len = SPILL;
                    (*last).next = std::ptr::null_mut();
                }
            }
        }
        if !list.head.is_null() {
            let block = list.head;
            list.head = (*block).next;
            list.len -= 1;
            unlock(&slot.lock);
            return block.cast();
        }
        // Nothing freed to reuse: one block from the system allocator, outside
        // the slot's lock.
        unlock(&slot.lock);
        System.alloc(Self::block_layout(class))
    }

    #[inline]
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if !Self::small(&layout) {
            return System.dealloc(ptr, layout);
        }
        let class = Self::class(layout.size());
        let slot = self.slot();
        lock(&slot.lock);
        let data = &mut *slot.data.get();
        let list = &mut data.free[class];
        let node = ptr.cast::<Node>();
        (*node).next = list.head;
        if list.head.is_null() {
            list.tail = node;
        }
        list.head = node;
        list.len += 1;
        let mut give_back = std::ptr::null_mut::<Node>();
        if list.len == SPILL {
            // A full batch. The one kept back before it goes to the shared stack,
            // or back to the system allocator when the stack is full.
            if !list.spare_head.is_null() {
                let last = list.spare_tail;
                lock(&self.shared.lock);
                let batches = &mut (*self.shared.batches.get())[class];
                if *batches < SHARED_CAP {
                    let top = &mut (*self.shared.tops.get())[class];
                    (*last).next = std::ptr::null_mut();
                    (*last).batch_head = list.spare_head;
                    (*last).next = *top;
                    *top = last;
                    *batches += 1;
                } else {
                    give_back = list.spare_head;
                    (*last).next = std::ptr::null_mut();
                }
                unlock(&self.shared.lock);
            }
            list.spare_head = list.head;
            list.spare_tail = list.tail;
            list.head = std::ptr::null_mut();
            list.tail = std::ptr::null_mut();
            list.len = 0;
        }
        unlock(&slot.lock);
        let layout = Self::block_layout(class);
        while !give_back.is_null() {
            let next = (*give_back).next;
            System.dealloc(give_back.cast(), layout);
            give_back = next;
        }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if !Self::small(&layout) {
            return System.alloc_zeroed(layout);
        }
        let ptr = self.alloc(layout);
        if !ptr.is_null() {
            std::ptr::write_bytes(ptr, 0, layout.size());
        }
        ptr
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_layout = Layout::from_size_align_unchecked(new_size, layout.align());
        match (Self::small(&layout), Self::small(&new_layout)) {
            (false, false) => System.realloc(ptr, layout, new_size),
            // Same size class: the block already fits.
            (true, true) if Self::class(layout.size()) == Self::class(new_size) => ptr,
            _ => {
                let new = self.alloc(new_layout);
                if !new.is_null() {
                    std::ptr::copy_nonoverlapping(ptr, new, layout.size().min(new_size));
                    self.dealloc(ptr, layout);
                }
                new
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fill a block with a byte that names it, and check it before freeing: a
    /// block handed to two owners, or a list that links through live memory,
    /// shows as a wrong byte.
    fn churn(a: &SlotAlloc, seed: u64, rounds: usize) {
        let mut x = seed | 1;
        let mut next = move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        let mut live: Vec<(*mut u8, Layout, u8)> = Vec::new();
        for _ in 0..rounds {
            let r = next();
            if live.len() < 4000 && r % 3 != 0 {
                let size = match r >> 8 & 7 {
                    0 => 1,
                    1 => 8,
                    2 => 16,
                    3 => 100,
                    4 => 512,
                    5 => 513,
                    6 => 4000,
                    _ => (r >> 16) as usize % 600 + 1,
                };
                let align = if r >> 40 & 15 == 0 { 64 } else { 8 };
                let layout = Layout::from_size_align(size, align).unwrap();
                let tag = (r >> 24) as u8;
                unsafe {
                    let p = a.alloc(layout);
                    assert!(!p.is_null());
                    assert_eq!(p as usize % layout.align(), 0);
                    std::ptr::write_bytes(p, tag, size);
                    live.push((p, layout, tag));
                }
            } else if !live.is_empty() {
                let i = (r >> 20) as usize % live.len();
                let (p, layout, tag) = live.swap_remove(i);
                unsafe {
                    for k in 0..layout.size() {
                        assert_eq!(*p.add(k), tag, "a block was overwritten");
                    }
                    if r & 4 == 0 {
                        a.dealloc(p, layout);
                    } else {
                        // grow or shrink, keeping the content
                        let n = (r >> 30) as usize % 700 + 1;
                        let q = a.realloc(p, layout, n);
                        for k in 0..layout.size().min(n) {
                            assert_eq!(*q.add(k), tag, "realloc lost content");
                        }
                        let nl = Layout::from_size_align(n, layout.align()).unwrap();
                        std::ptr::write_bytes(q, tag, n);
                        live.push((q, nl, tag));
                    }
                }
            }
        }
        for (p, layout, tag) in live {
            unsafe {
                for k in 0..layout.size() {
                    assert_eq!(*p.add(k), tag);
                }
                a.dealloc(p, layout);
            }
        }
    }

    #[test]
    fn single_thread_churn_keeps_blocks_apart() {
        let a = SlotAlloc::new();
        churn(&a, 0x9e37_79b9, 200_000);
    }

    #[test]
    fn threads_that_allocate_and_free_each_others_blocks() {
        // A producer allocates, a consumer frees: the lists spill to the shared
        // list and come back, and nothing is handed out twice.
        let a = std::sync::Arc::new(SlotAlloc::new());
        let (tx, rx) = std::sync::mpsc::sync_channel::<(usize, usize, u8)>(1024);
        let producer = {
            let a = a.clone();
            std::thread::spawn(move || {
                for i in 0..400_000usize {
                    let size = 16 + (i % 31) * 16;
                    let layout = Layout::from_size_align(size, 8).unwrap();
                    let tag = i as u8;
                    unsafe {
                        let p = a.alloc(layout);
                        std::ptr::write_bytes(p, tag, size);
                        tx.send((p as usize, size, tag)).unwrap();
                    }
                }
            })
        };
        let consumer = {
            let a = a.clone();
            std::thread::spawn(move || {
                let mut n = 0usize;
                while let Ok((p, size, tag)) = rx.recv() {
                    let p = p as *mut u8;
                    unsafe {
                        for k in 0..size {
                            assert_eq!(*p.add(k), tag);
                        }
                        a.dealloc(p, Layout::from_size_align(size, 8).unwrap());
                    }
                    n += 1;
                }
                n
            })
        };
        producer.join().unwrap();
        assert_eq!(consumer.join().unwrap(), 400_000);
    }

    #[test]
    fn many_threads_churn_at_once() {
        let a = std::sync::Arc::new(SlotAlloc::new());
        let hs: Vec<_> = (0..8u64)
            .map(|t| {
                let a = a.clone();
                std::thread::spawn(move || churn(&a, 0x1234_5678 + t * 7919, 150_000))
            })
            .collect();
        for h in hs {
            h.join().unwrap();
        }
    }

    #[test]
    fn a_spilled_list_is_reused_not_regrown() {
        // Free far more than SPILL blocks from one thread, then allocate the same
        // number from another: no new chunk should be needed for most of them.
        let a = std::sync::Arc::new(SlotAlloc::new());
        let layout = Layout::from_size_align(48, 8).unwrap();
        let blocks: Vec<usize> = (0..SPILL * 6)
            .map(|_| unsafe { a.alloc(layout) as usize })
            .collect();
        let lo = *blocks.iter().min().unwrap();
        let hi = *blocks.iter().max().unwrap();
        for b in &blocks {
            unsafe { a.dealloc(*b as *mut u8, layout) };
        }
        let again: Vec<usize> = {
            let a = a.clone();
            std::thread::spawn(move || {
                (0..SPILL * 4)
                    .map(|_| unsafe { a.alloc(layout) as usize })
                    .collect()
            })
            .join()
            .unwrap()
        };
        let reused = again.iter().filter(|b| **b >= lo && **b <= hi).count();
        assert!(
            reused * 2 > again.len(),
            "only {reused} of {} blocks came from the spilled lists",
            again.len()
        );
    }
}
