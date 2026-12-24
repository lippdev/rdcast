//! Keep native paths ahead of MFTs and never silently use CPU in hardware-only mode.
use crate::EncoderDescriptor;
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Backend {
    Native(u32),
    MediaFoundation(EncoderDescriptor),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub adapter: Option<u32>,
    pub backend: Backend,
}
pub fn choices(
    adapters: &[(u32, u32, usize)],
    mfts: &[EncoderDescriptor],
    preferred: Option<&str>,
    hardware_only: bool,
    native: impl Fn(u32) -> bool,
) -> Vec<Choice> {
    let mut result = Vec::new();
    for &(index, id, _) in adapters {
        if native(id) {
            result.push(Choice {
                adapter: Some(index),
                backend: Backend::Native(id),
            });
        }
    }
    let mut devices: Vec<_> = adapters.iter().map(|a| Some(a.0)).collect();
    if devices.is_empty() {
        devices.push(None);
    }
    for hardware in [true, false] {
        if hardware_only && !hardware {
            break;
        }
        for &adapter in &devices {
            for desc in mfts.iter().filter(|d| d.hardware == hardware) {
                let choice = Choice {
                    adapter,
                    backend: Backend::MediaFoundation(desc.clone()),
                };
                if !result.contains(&choice) {
                    result.push(choice);
                }
            }
        }
    }
    if let Some(preferred) = preferred {
        result.sort_by_key(
            |c| !matches!(&c.backend,Backend::MediaFoundation(d) if d.name==preferred),
        );
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Vendor;
    fn codecs() -> Vec<EncoderDescriptor> {
        vec![
            EncoderDescriptor {
                name: "CPU".into(),
                vendor: Vendor::Microsoft,
                hardware: false,
            },
            EncoderDescriptor {
                name: "GPU".into(),
                vendor: Vendor::Other,
                hardware: true,
            },
        ]
    }
    #[test]
    fn hybrid_tries_both_gpus_before_mft_and_cpu() {
        let list = choices(
            &[(1, 0x1002, 16), (0, 0x8086, 0)],
            &codecs(),
            None,
            false,
            |_| true,
        );
        assert_eq!(list.len(), 6);
        assert_eq!(list[0].backend, Backend::Native(0x1002));
        assert_eq!(list[1].backend, Backend::Native(0x8086));
        assert!(matches!(&list[2].backend,Backend::MediaFoundation(d) if d.hardware));
        assert!(matches!(&list[4].backend,Backend::MediaFoundation(d) if !d.hardware));
    }
    #[test]
    fn hardware_only_never_uses_software() {
        let list = choices(&[(0, 42, 0)], &codecs(), Some("CPU"), true, |_| false);
        assert_eq!(list.len(), 1);
        assert!(matches!(&list[0].backend,Backend::MediaFoundation(d) if d.hardware));
    }
    #[test]
    fn no_vendor_sdk_still_tries_system_encoders() {
        let list = choices(&[], &codecs(), Some("CPU"), false, |_| false);
        assert_eq!(list[0].adapter, None);
        assert!(matches!(&list[0].backend,Backend::MediaFoundation(d) if !d.hardware));
    }
}
