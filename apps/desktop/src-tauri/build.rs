fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS is required");
    assert!(
        target == "macos" || target == "windows",
        "Pin desktop supports macOS and Windows only. Linux is blocked pending D-Bus maintenance and native acceptance; see docs/security/rust-upstream-warnings.md"
    );
    tauri_build::build();
    if std::env::var_os("CARGO_FEATURE_GLINER").is_some() {
        assert_eq!(std::env::var("TARGET").unwrap(), "aarch64-apple-darwin");
        gliner();
    }
}

// Model-enabled builds are explicit. Never fetch build inputs or load code from user-writable model folders.
fn gliner() {
    use std::{path::PathBuf, process::Command};
    let root =
        PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("target/pii/ort");
    let obj = PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("gliner.o");
    println!("cargo:rerun-if-changed=src/gliner.mm");
    println!("cargo:rerun-if-changed={}/include", root.display());
    assert!(
        Command::new("xcrun")
            .args([
                "clang++",
                "-arch",
                "arm64",
                "-std=c++17",
                "-O2",
                "-fobjc-arc",
                "-mmacosx-version-min=14.0",
                "-I"
            ])
            .arg(root.join("include"))
            .args(["-c", "src/gliner.mm", "-o"])
            .arg(&obj)
            .status()
            .unwrap()
            .success(),
        "Prepare the pinned ONNX runtime first (apps/desktop/README.md)"
    );
    println!("cargo:rustc-link-arg={}", obj.display());
    println!("cargo:rustc-link-search=native={}/lib", root.display());
    println!("cargo:rustc-link-lib=dylib=onnxruntime");
    println!("cargo:rustc-link-lib=c++");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
    if std::env::var("PROFILE").unwrap() == "debug" {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{}/lib", root.display());
    }
}
