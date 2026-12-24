//! A single encoder per stream, shared by all viewers.
use crate::{
    EncodedFrame, EncoderConfig, EncoderDescriptor, EncoderError, H264Encoder, SubmitOutcome,
    Vendor,
};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};

pub enum VideoEncoder {
    Mf(Box<H264Encoder>),
    #[cfg(native_video)]
    Native(Box<native::Native>),
}

impl VideoEncoder {
    pub fn native(
        device: &ID3D11Device,
        vendor: u32,
        config: EncoderConfig,
    ) -> Result<Self, EncoderError> {
        #[cfg(native_video)]
        return native::Native::open(device, vendor, config).map(|n| Self::Native(Box::new(n)));
        #[cfg(not(native_video))]
        {
            let _ = (device, vendor, config);
            Err(EncoderError::Unsupported)
        }
    }
    pub fn media_foundation(
        device: &ID3D11Device,
        config: EncoderConfig,
        desc: &EncoderDescriptor,
    ) -> Result<Self, EncoderError> {
        H264Encoder::specific(device, config, desc).map(|e| Self::Mf(Box::new(e)))
    }
    pub fn descriptor(&self) -> &EncoderDescriptor {
        match self {
            Self::Mf(e) => e.descriptor(),
            #[cfg(native_video)]
            Self::Native(e) => &e.desc,
        }
    }
    pub fn config(&self) -> &EncoderConfig {
        match self {
            Self::Mf(e) => e.config(),
            #[cfg(native_video)]
            Self::Native(e) => &e.cfg,
        }
    }
    pub fn codec_string(&self) -> Option<String> {
        match self {
            Self::Mf(e) => e.codec_string(),
            #[cfg(native_video)]
            Self::Native(e) => e.params.codec_string(),
        }
    }
    pub fn ready_for_input(&self) -> bool {
        match self {
            Self::Mf(e) => e.ready_for_input(),
            #[cfg(native_video)]
            Self::Native(_) => true,
        }
    }
    pub fn poll(&mut self, out: &mut Vec<EncodedFrame>) -> Result<(), EncoderError> {
        match self {
            Self::Mf(e) => e.poll(out),
            #[cfg(native_video)]
            Self::Native(_) => Ok(()),
        }
    }
    pub fn set_bitrate(&mut self, kbps: u32) -> bool {
        match self {
            Self::Mf(e) => e.set_bitrate(kbps),
            #[cfg(native_video)]
            Self::Native(e) => e.set_bitrate(kbps),
        }
    }
    pub fn submit(
        &mut self,
        source: &ID3D11Texture2D,
        w: u32,
        h: u32,
        pts: i64,
        key: bool,
        out: &mut Vec<EncodedFrame>,
    ) -> Result<SubmitOutcome, EncoderError> {
        match self {
            Self::Mf(e) => e.submit(source, w, h, pts, key, out),
            #[cfg(native_video)]
            Self::Native(e) => e.submit(source, w, h, pts, key, out),
        }
    }
}

pub fn native_name(vendor: u32) -> Option<(&'static str, Vendor)> {
    if !cfg!(native_video) {
        return None;
    }
    match vendor {
        0x1002 => Some(("AMD AMF", Vendor::Amd)),
        0x10de => Some(("NVIDIA NVENC", Vendor::Nvidia)),
        0x8086 => Some(("Intel Quick Sync", Vendor::Intel)),
        _ => None,
    }
}

#[cfg(native_video)]
mod native {
    use super::*;
    use crate::{
        annexb::{self, ParameterSets},
        convert::VideoConverter,
        sizing::{bitrate_bps, gop_frames},
    };
    use std::{ffi::c_void, ptr::NonNull};
    use windows::core::Interface;

    #[repr(C)]
    struct Config {
        w: u32,
        h: u32,
        fps: u32,
        bps: u32,
        gop: u32,
    }
    unsafe extern "C" {
        fn rd_open(dev: *mut c_void, vendor: u32, c: Config) -> *mut c_void;
        fn rd_close(s: *mut c_void);
        fn rd_frame(
            s: *mut c_void,
            tex: *mut c_void,
            pts: i64,
            key: bool,
            dst: *mut u8,
            cap: u32,
        ) -> i32;
        fn rd_bitrate(s: *mut c_void, bps: u32) -> bool;
    }
    pub struct Native {
        handle: NonNull<c_void>,
        converter: VideoConverter,
        bytes: Vec<u8>,
        pub(super) params: ParameterSets,
        pub(super) desc: EncoderDescriptor,
        pub(super) cfg: EncoderConfig,
    }
    impl Drop for Native {
        fn drop(&mut self) {
            // SAFETY: unique ownership of the session, device and buffers still live.
            unsafe { rd_close(self.handle.as_ptr()) }
        }
    }
    impl Native {
        pub(super) fn open(
            device: &ID3D11Device,
            id: u32,
            cfg: EncoderConfig,
        ) -> Result<Self, EncoderError> {
            let (name, vendor) = native_name(id).ok_or(EncoderError::Unsupported)?;
            if cfg.fps == 0 {
                return Err(EncoderError::Unsupported);
            }
            let converter = VideoConverter::new(device, cfg.width, cfg.height, cfg.fps)?;
            let c = Config {
                w: cfg.width,
                h: cfg.height,
                fps: cfg.fps,
                bps: bitrate_bps(cfg.bitrate_kbps),
                gop: gop_frames(cfg.fps, cfg.keyframe_interval_s),
            };
            // SAFETY: valid D3D device, retained by the converter and driver.
            let handle = NonNull::new(unsafe { rd_open(device.as_raw(), id, c) })
                .ok_or(EncoderError::NoEncoder)?;
            Ok(Self {
                handle,
                converter,
                bytes: vec![0; 4 * 1024 * 1024],
                params: Default::default(),
                desc: EncoderDescriptor {
                    name: name.into(),
                    vendor,
                    hardware: true,
                },
                cfg,
            })
        }
        pub(super) fn set_bitrate(&mut self, kbps: u32) -> bool {
            // SAFETY: session exclusively borrowed.
            let ok = unsafe { rd_bitrate(self.handle.as_ptr(), bitrate_bps(kbps)) };
            if ok {
                self.cfg.bitrate_kbps = kbps;
            }
            ok
        }
        pub(super) fn submit(
            &mut self,
            source: &ID3D11Texture2D,
            w: u32,
            h: u32,
            pts: i64,
            key: bool,
            out: &mut Vec<EncodedFrame>,
        ) -> Result<SubmitOutcome, EncoderError> {
            let tex = self.converter.convert(source, w, h)?;
            // SAFETY: session, D3D texture and writable output buffer live through the synchronous call.
            let len = unsafe {
                rd_frame(
                    self.handle.as_ptr(),
                    tex.as_raw(),
                    pts,
                    key,
                    self.bytes.as_mut_ptr(),
                    self.bytes.len() as u32,
                )
            };
            let au = self
                .bytes
                .get(..len as usize)
                .and_then(|data| annexb::normalize(data, &mut self.params))
                .ok_or_else(|| EncoderError::Platform {
                    context: "H.264",
                    message: format!("{}: saída inválida ({len})", self.desc.name),
                })?;
            out.push(EncodedFrame {
                data: au.data,
                pts_hns: pts,
                keyframe: au.keyframe,
            });
            Ok(SubmitOutcome::Accepted)
        }
    }
}
