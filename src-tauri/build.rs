fn main() {
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("windows" | "linux") => tauri_build::build(),
        _ => panic!("veditor supports Windows and Linux only"),
    }
}
