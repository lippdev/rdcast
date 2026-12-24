//! One local snapshot per source when the picker opens. No continuous polling.
use crate::ui::AppWindow;
use slint::{ComponentHandle, Image, Model, Rgb8Pixel, SharedPixelBuffer};
use vellcast_core::SourceInfo;
#[cfg(windows)]
pub use win::primary;
#[cfg(not(windows))]
pub fn primary(_: &SourceInfo) -> bool {
    false
}

pub fn load(ui: &AppWindow, sources: Vec<SourceInfo>) {
    let all = ui.get_modal() == 1;
    let selected = ui.get_selected_source();
    crate::actions::background(
        ui,
        move || {
            sources
                .into_iter()
                .enumerate()
                .map(|(i, s)| {
                    if !all && i as i32 != selected {
                        return (s.id, None);
                    }
                    #[cfg(windows)]
                    let pixels = win::snapshot(&s);
                    #[cfg(not(windows))]
                    let pixels: Option<Vec<u8>> = None;
                    (s.id, pixels)
                })
                .collect::<Vec<_>>()
        },
        |ui, data| {
            if !ui.window().is_visible() {
                return;
            }
            let model = ui.get_sources();
            for (i, (id, pixels)) in data.into_iter().enumerate() {
                if let Some(rgb) = pixels
                    && let Some(mut item) = model.row_data(i)
                    && crate::with_state(|st| st.sources.get(i).is_some_and(|s| s.id == id))
                        .unwrap_or(false)
                {
                    item.preview = Image::from_rgb8(
                        SharedPixelBuffer::<Rgb8Pixel>::clone_from_slice(&rgb, 192, 108),
                    );
                    model.set_row_data(i, item);
                }
            }
        },
    );
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win {
    use vellcast_core::{SourceInfo, SourceKind};
    use windows::Win32::{Foundation::HWND, Graphics::Gdi::*};
    fn monitor(s: &SourceInfo) -> Option<MONITORINFO> {
        if s.kind != SourceKind::Monitor {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: Win32 validates the enumerated monitor handle and writes to a sized buffer.
        unsafe {
            GetMonitorInfoW(HMONITOR(s.id.0 as *mut _), &mut info)
                .as_bool()
                .then_some(info)
        }
    }
    pub fn primary(s: &SourceInfo) -> bool {
        monitor(s).is_some_and(|m| m.dwFlags & 1 != 0)
    }
    pub fn snapshot(s: &SourceInfo) -> Option<Vec<u8>> {
        let (window, x, y) = if s.kind == SourceKind::Monitor {
            let rect = monitor(s)?.rcMonitor;
            (None, rect.left, rect.top)
        } else {
            (Some(HWND(s.id.0 as *mut _)), 0, 0)
        };
        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: 192,
            biHeight: -108,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        // SAFETY: The top-down 32bpp DIB has 192*108 aligned pixels. Read only
        // after a successful blit and flush, restore selection before deletion.
        unsafe {
            let src = GetWindowDC(window);
            if src.is_invalid() {
                return None;
            }
            let dst = CreateCompatibleDC(Some(src));
            let mut result = None;
            if !dst.is_invalid() {
                if let Ok(bitmap) =
                    CreateDIBSection(Some(src), &info, DIB_RGB_COLORS, &mut bits, None, 0)
                {
                    let old = SelectObject(dst, HGDIOBJ(bitmap.0));
                    if !old.is_invalid() {
                        let _ = SetStretchBltMode(dst, COLORONCOLOR);
                        if !bits.is_null()
                            && StretchBlt(
                                dst,
                                0,
                                0,
                                192,
                                108,
                                Some(src),
                                x,
                                y,
                                s.width as i32,
                                s.height as i32,
                                SRCCOPY,
                            )
                            .as_bool()
                            && GdiFlush().as_bool()
                        {
                            let data = std::slice::from_raw_parts(bits.cast::<u8>(), 192 * 108 * 4);
                            result = Some(
                                data.chunks_exact(4)
                                    .flat_map(|p| [p[2], p[1], p[0]])
                                    .collect(),
                            );
                        }
                        let _ = SelectObject(dst, old);
                    }
                    let _ = DeleteObject(HGDIOBJ(bitmap.0));
                }
                let _ = DeleteDC(dst);
            }
            let _ = ReleaseDC(window, src);
            result
        }
    }
}
