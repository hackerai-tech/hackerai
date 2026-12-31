fn main() {
    // Tauri embeds Common Controls v6 into application binaries, but not the
    // library test harness or examples. Those otherwise fail before running
    // any Windows test with STATUS_ENTRYPOINT_NOT_FOUND (TaskDialogIndirect).
    println!("cargo:rerun-if-env-changed=HACKERAI_TEST_MANIFEST");
    if std::env::var("HACKERAI_TEST_MANIFEST").as_deref() == Ok("1")
        && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
    {
        let manifest = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("tests/fixtures/windows-test.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }

    // Only debug builds load a locally served site, so only they give one access
    // to the native commands. An explicit pattern turns off Tauri's own watch.
    println!("cargo:rerun-if-changed=capabilities");
    let capabilities = if std::env::var("PROFILE").as_deref() == Ok("debug") {
        "./capabilities/**/*.json"
    } else {
        "./capabilities/*.json"
    };
    tauri_build::try_build(tauri_build::Attributes::new().capabilities_path_pattern(capabilities))
        .expect("failed to run the Tauri build script")
}
