//! The private copy gets a small trailer after CI. Never log or publish it.
use std::io::{Read, Seek, SeekFrom};

fn key(mut file: impl Read + Seek) -> Option<String> {
    file.seek(SeekFrom::End(-12)).ok()?;
    let mut footer = [0; 12];
    file.read_exact(&mut footer).ok()?;
    if &footer[4..] != b"RDHUB001" {
        return None;
    }
    let size = u32::from_le_bytes(footer[..4].try_into().ok()?);
    if !(16..=4096).contains(&size) {
        return None;
    }
    file.seek(SeekFrom::End(-12 - i64::from(size))).ok()?;
    let mut data = vec![0; size as usize];
    file.read_exact(&mut data).ok()?;
    let token = String::from_utf8(data).ok()?;
    crate::relay_api::is_safe_id(&token).then_some(token)
}

pub fn hub_credentials() -> Option<(String, String)> {
    let token = key(std::fs::File::open(std::env::current_exe().ok()?).ok()?)?;
    Some((crate::settings::DEFAULT_RELAY_URL.to_owned(), token))
}

pub fn link() -> Option<String> {
    let (base, token) = hub_credentials()?;
    Some(format!("{base}#chave={token}"))
}

#[test]
fn private_trailer() {
    use std::io::Cursor;
    let mut bytes = b"MZ-test-0123456789abcdef".to_vec();
    assert!(key(Cursor::new(&bytes)).is_none());
    bytes.extend(16u32.to_le_bytes());
    bytes.extend(b"RDHUB001");
    assert_eq!(
        key(Cursor::new(&bytes)).as_deref(),
        Some("0123456789abcdef")
    );
    bytes.pop();
    assert!(key(Cursor::new(bytes)).is_none());
}
