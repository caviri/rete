#[cfg(feature = "jemalloc")]
mod allocator;

fn main() -> std::process::ExitCode {
    rete_cli::run_cli()
}
