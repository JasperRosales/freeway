//! The `freeway` CLI, runnable without building the window:
//! `cargo run -p freeway-core --example freeway -- status`
fn main() {
    std::process::exit(freeway_core::cli::main());
}
