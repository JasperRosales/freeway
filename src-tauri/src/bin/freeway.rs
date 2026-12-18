//! `freeway`: the command-line version, installed next to the window.
fn main() {
    std::process::exit(freeway_core::cli::main());
}
