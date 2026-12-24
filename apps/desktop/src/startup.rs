//! Inicialização por usuário. O Windows inicia a bandeja sem iniciar uma captura.
#[cfg(windows)]
fn registry() -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let mut command =
        std::process::Command::new(std::path::PathBuf::from(windows).join(r"System32\reg.exe"));
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

#[cfg(all(windows, not(test)))]
const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(all(windows, test))]
const RUN: &str = r"HKCU\Software\RdCast\StartupTest";

#[cfg(windows)]
fn entry() -> std::io::Result<String> {
    let exe = std::env::current_exe()?;
    Ok(format!(r#""{}" --tray"#, exe.display()))
}

#[cfg(windows)]
pub fn enabled() -> bool {
    registry()
        .args(["query", RUN, "/v", "RdCast"])
        .output()
        .is_ok_and(|out| out.status.success())
}

#[cfg(windows)]
pub fn set(enabled: bool) -> std::io::Result<()> {
    let mut command = registry();
    if enabled {
        command.args([
            "add",
            RUN,
            "/v",
            "RdCast",
            "/t",
            "REG_SZ",
            "/d",
            &entry()?,
            "/f",
        ]);
    } else {
        command.args(["delete", RUN, "/v", "RdCast", "/f"]);
    }
    if !command.output()?.status.success() {
        return Err(std::io::Error::other("Windows recusou a alteração"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn enabled() -> bool {
    false
}

#[cfg(not(windows))]
pub fn set(_: bool) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[cfg(all(test, windows))]
#[test]
fn startup_roundtrip() {
    set(true).expect("register test entry");
    assert!(enabled());
    let saved = registry()
        .args(["query", RUN, "/v", "RdCast"])
        .output()
        .expect("read startup entry");
    assert!(String::from_utf8_lossy(&saved.stdout).contains("--tray"));
    set(false).expect("remove test entry");
    assert!(!enabled());
}
