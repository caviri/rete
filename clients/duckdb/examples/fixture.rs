//! Builds a test fixture: `cargo run --release --example fixture -- in.nt out.rete`.
//!
//! The repository tracks graph sources, not `.rete` files (the format moves
//! between releases), so `make test_release` builds the fixtures the SQL tests
//! read from `test/data/*.nt` with the engine this extension links.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [src, out] = args.as_slice() else {
        eprintln!("usage: fixture <in.nt> <out.rete>");
        std::process::exit(2);
    };
    let text = std::fs::read_to_string(src).unwrap_or_else(|e| panic!("{src}: {e}"));
    let quads =
        rete_core::ingest::parse_statements(&text, "nt").unwrap_or_else(|e| panic!("{src}: {e}"));
    let (bytes, _) = rete_core::ingest::assemble_dataset_quad(quads, &[]);
    std::fs::write(out, bytes).unwrap_or_else(|e| panic!("{out}: {e}"));
}
