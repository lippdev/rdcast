fn main() {
    println!("cargo:rustc-check-cfg=cfg(native_video)");
    println!("cargo:rerun-if-env-changed=RDCAST_VIDEO_SDK");
    println!("cargo:rerun-if-changed=src/native.cpp");
    if std::env::var("TARGET").as_deref() != Ok("x86_64-pc-windows-msvc") {
        return;
    }
    let Some(root) = std::env::var_os("RDCAST_VIDEO_SDK") else {
        println!(
            "cargo:warning=Media Foundation only. Run tools/video-sdk.ps1 to enable native GPU SDKs."
        );
        return;
    };
    let root = std::path::PathBuf::from(root);
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .flag("/EHsc")
        .include(root.join("AMF/amf/public/include"))
        .include(root.join("nv/include"))
        .include(root.join("libvpl/api"))
        .file("src/native.cpp")
        .compile("rdvideo");
    println!(
        "cargo:rustc-link-search=native={}",
        root.join("build/Release").display()
    );
    println!("cargo:rustc-link-lib=static=vpl");
    for lib in [
        "cfgmgr32", "advapi32", "ole32", "dxgi", "setupapi", "shlwapi", "gdi32", "user32",
    ] {
        println!("cargo:rustc-link-lib={lib}");
    }
    println!("cargo:rustc-cfg=native_video");
}
