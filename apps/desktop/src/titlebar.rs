//! A frameless HWND has no system caption. Keep movement in client space
//! instead of synthesizing a non-client click (which paints a native frame).
use crate::ui::AppWindow;
use slint::{
    ComponentHandle,
    winit_030::{WinitWindowAccessor, winit::dpi::PhysicalPosition},
};

type Point = PhysicalPosition<i32>;

#[derive(Clone, Copy)]
struct Drag {
    cursor: Point,
    origin: Point,
    threshold: i32,
    started: bool,
}

impl Drag {
    fn target(&mut self, cursor: Point) -> Option<Point> {
        let dx = cursor.x - self.cursor.x;
        let dy = cursor.y - self.cursor.y;
        if !self.started && dx.abs().max(dy.abs()) < self.threshold {
            return None;
        }
        self.started = true;
        Some(Point::new(self.origin.x + dx, self.origin.y + dy))
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn cursor() -> Option<Point> {
    use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
    let mut pos = POINT::default();
    // SAFETY: the output points to a writable POINT for the entire call.
    unsafe { GetCursorPos(&mut pos) }.ok()?;
    Some(Point::new(pos.x, pos.y))
}

pub fn wire(ui: &AppWindow) {
    let weak = ui.as_weak();
    #[cfg(windows)]
    let drag = std::cell::Cell::new(None::<Drag>);
    ui.on_drag_title(move |begin| {
        let Some(ui) = weak.upgrade() else { return };
        ui.window().with_winit_window(|window| {
            #[cfg(windows)]
            {
                if begin {
                    drag.set(None);
                }
                let Some(pos) = cursor() else { return };
                if begin {
                    if let Ok(origin) = window.outer_position() {
                        drag.set(Some(Drag {
                            cursor: pos,
                            origin,
                            threshold: (4.0 * window.scale_factor()).ceil() as i32,
                            started: false,
                        }));
                    }
                } else if let Some(mut state) = drag.get()
                    && let Some(target) = state.target(pos)
                {
                    drag.set(Some(state));
                    if window.outer_position().ok() != Some(target) {
                        window.set_outer_position(target);
                    }
                }
            }
            #[cfg(not(windows))]
            if begin {
                let _ = window.drag_window();
            }
        });
    });
}

#[test]
fn click_is_inert_and_drag_stays_anchored_across_monitors() {
    let mut drag = Drag {
        cursor: Point::new(20, 80),
        origin: Point::new(-15, 60),
        threshold: 4,
        started: false,
    };
    assert_eq!(drag.target(Point::new(20, 80)), None);
    assert_eq!(drag.target(Point::new(23, 79)), None);
    assert_eq!(drag.target(Point::new(-10, 90)), Some(Point::new(-45, 70)));
    assert_eq!(drag.target(Point::new(21, 80)), Some(Point::new(-14, 60)));
}
