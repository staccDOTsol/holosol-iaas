fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=proto/geyser.proto");

    if std::env::var_os("PROTOC").is_none()
        && !std::path::Path::new("/usr/bin/protoc").exists()
    {
        if let Ok(protoc_path) = protoc_bin_vendored::protoc_bin_path() {
            // SAFETY: build script runs single-threaded before spawning protoc.
            unsafe {
                std::env::set_var("PROTOC", protoc_path);
            }
        }
    }

    tonic_build::configure()
        .build_server(true)
        .build_client(true)
        .compile_protos(&["proto/geyser.proto"], &["proto"])?;
    Ok(())
}
