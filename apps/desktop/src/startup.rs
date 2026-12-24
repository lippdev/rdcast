//! Inicialização por usuário. O Windows inicia a bandeja sem iniciar uma captura.
#[cfg(windows)]
fn registry() -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new("reg.exe");
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

#[cfg(windows)]
const RUN: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(windows)]
fn entry() -> std::io::Result<String> {
    let exe = std::env::current_exe()?;
    Ok(format!(r#""{}" --tray"#, exe.display()))
}

#[cfg(windows)]
pub fn enabled() -> bool {
    let Ok(value) = entry() else { return false };
    registry()
        .args(["query", RUN, "/v", "RdCast"])
        .output()
        .is_ok_and(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).contains(&value))
}

#[cfg(windows)]
pub fn set(enabled: bool) -> std::io::Result<()> {
    let mut command = registry();
    if enabled {
        command.args(["add", RUN, "/v", "RdCast", "/t", "REG_SZ", "/d", &entry()?, "/f"]);
    } else {
        command.args(["delete", RUN, "/v", "RdCast", "/f"]);
    }
    if !command.output()?.status.success() {
        return Err(std::io::Error::other("Windows recusou a alteração"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn enabled() -> bool { false }

#[cfg(not(windows))]
pub fn set(_: bool) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}
