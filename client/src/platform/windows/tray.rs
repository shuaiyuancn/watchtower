//! The Watchtower tray icon on Windows, run on its own thread with a Win32
//! message pump. Shows the child's remaining screen time as a small badge icon,
//! a hover tooltip, and an information-only popup menu on left or right click.

use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use tracing::{info, warn};

use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, TRUE, WPARAM},
        Graphics::Gdi::{
            CreateBitmap, CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC,
            DeleteObject, DrawTextW, GdiFlush, SelectObject, SetBkMode, SetTextColor,
            ANTIALIASED_QUALITY, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CLIP_DEFAULT_PRECIS,
            DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE,
            DT_VCENTER, FF_SWISS, FW_BOLD, HDC, HGDIOBJ, OUT_DEFAULT_PRECIS, TRANSPARENT,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::Shell::{
            Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY,
            NOTIFYICONDATAW,
        },
        UI::WindowsAndMessaging::{
            AppendMenuW, ChangeWindowMessageFilterEx, CreateIconIndirect, CreatePopupMenu,
            CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu, DispatchMessageW,
            GetCursorPos, GetMessageW, GetSystemMetrics, KillTimer, LoadIconW, PostMessageW,
            PostQuitMessage, RegisterClassW, RegisterWindowMessageW, SetForegroundWindow,
            SetTimer, TrackPopupMenu, TranslateMessage, CW_USEDEFAULT, HICON, ICONINFO,
            IDI_APPLICATION, IDI_SHIELD, MF_DISABLED, MF_GRAYED, MF_STRING, MSG, MSGFLT_ALLOW,
            SM_CXSMICON, TPM_BOTTOMALIGN, TPM_LEFTALIGN, TPM_RIGHTBUTTON, WINDOW_EX_STYLE,
            WM_CONTEXTMENU, WM_DESTROY, WM_LBUTTONUP, WM_NULL, WM_RBUTTONUP, WM_TIMER, WM_USER,
            WNDCLASSW, WS_OVERLAPPEDWINDOW,
        },
    },
};

use crate::status::{build_tray_view, TrayView};

const WM_TRAY_CALLBACK: u32 = WM_USER + 101;
const WM_TRAY_UPDATE: u32 = WM_USER + 102;
const TIMER_RETRY_ADD: usize = 1;
const RETRY_ADD_MS: u32 = 5_000;

struct TrayShared {
    hwnd: isize,
    view: TrayView,
}

static TRAY_STATE: OnceLock<Mutex<TrayShared>> = OnceLock::new();

fn shared() -> &'static Mutex<TrayShared> {
    TRAY_STATE.get_or_init(|| {
        Mutex::new(TrayShared {
            hwnd: 0,
            view: build_tray_view(None),
        })
    })
}

struct TrayWindowState {
    nid: NOTIFYICONDATAW,
    shield_icon: HICON,
    custom_icon: Option<HICON>,
    added: bool,
    applied_badge: String,
    applied_tooltip: String,
}

/// The registered "TaskbarCreated" message, or 0 before it is registered.
static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);

thread_local! {
    static WINDOW_STATE: RefCell<Option<TrayWindowState>> = const { RefCell::new(None) };
}

/// Run `f` on the tray state. Shell_NotifyIconW waits on Explorer and can
/// dispatch messages sent to our window meanwhile, so `window_proc` may be
/// re-entered while the state is borrowed. A panic there would abort the whole
/// client; instead the message is posted again and handled afterwards.
unsafe fn with_state(hwnd: HWND, msg: u32, wparam: WPARAM, f: impl FnOnce(&mut TrayWindowState)) {
    WINDOW_STATE.with(|cell| match cell.try_borrow_mut() {
        Ok(mut guard) => {
            if let Some(state) = guard.as_mut() {
                f(state);
            }
        }
        Err(_) => {
            let _ = PostMessageW(hwnd, msg, wparam, LPARAM(0));
        }
    });
}

pub fn start_tray(device_id: String) {
    thread::spawn(move || {
        run_windows_tray(device_id);
    });
}

/// Update the tray icon, tooltip, and popup menu lines. Skips work when the
/// view is unchanged and never blocks the sync loop.
pub fn update_tray(view: &TrayView) {
    let hwnd = {
        let Ok(mut state) = shared().lock() else {
            return;
        };
        if state.view == *view {
            return;
        }
        state.view = view.clone();
        state.hwnd
    };

    if hwnd != 0 {
        unsafe {
            let _ = PostMessageW(
                HWND(hwnd as *mut core::ffi::c_void),
                WM_TRAY_UPDATE,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }
}

/// Escape `&` as `&&` so Win32 menu items display literal ampersands instead of
/// accelerator underlines.
fn escape_menu_text(text: &str) -> String {
    text.replace('&', "&&")
}

fn fill_sz_tip(sz_tip: &mut [u16; 128], tooltip: &str) {
    sz_tip.fill(0);
    let mut i = 0;
    for unit in tooltip.encode_utf16() {
        if i >= 127 {
            break;
        }
        sz_tip[i] = unit;
        i += 1;
    }
}

/// Pick the badge background color (B, G, R): red when 0m left, amber when
/// 1-15m left, blue otherwise.
fn badge_bg_bgr(badge: &str) -> (u8, u8, u8) {
    if badge == "0" {
        (38, 38, 220) // #DC2626
    } else if let Ok(mins) = badge.parse::<u32>() {
        if mins <= 15 {
            (6, 119, 217) // #D97706
        } else {
            (235, 99, 37) // #2563EB
        }
    } else {
        (235, 99, 37) // #2563EB
    }
}

struct DcGuard(HDC);
impl Drop for DcGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteDC(self.0);
            }
        }
    }
}

struct GdiObjGuard(HGDIOBJ);
impl Drop for GdiObjGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = DeleteObject(self.0);
            }
        }
    }
}

struct SelectGuard {
    hdc: HDC,
    prev: HGDIOBJ,
}
impl Drop for SelectGuard {
    fn drop(&mut self) {
        if !self.hdc.is_invalid() && !self.prev.is_invalid() {
            unsafe {
                let _ = SelectObject(self.hdc, self.prev);
            }
        }
    }
}

/// Render a crisp 32bpp badge icon at `SM_CXSMICON` size with white bold text
/// on a rounded solid background. Destroys every temporary GDI object on all
/// paths; the caller owns the returned `HICON` and must call `DestroyIcon`.
fn render_badge_icon(badge: &str) -> Option<HICON> {
    if badge.is_empty() {
        return None;
    }

    unsafe {
        let size = GetSystemMetrics(SM_CXSMICON).max(16);
        let hdc = CreateCompatibleDC(None);
        if hdc.is_invalid() {
            return None;
        }
        let _dc_guard = DcGuard(hdc);

        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = size;
        bmi.bmiHeader.biHeight = -size; // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;

        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let color_bmp = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
        let _color_guard = GdiObjGuard(HGDIOBJ(color_bmp.0));
        if bits.is_null() {
            return None;
        }

        let prev_bmp = SelectObject(hdc, HGDIOBJ(color_bmp.0));
        let _bmp_sel_guard = SelectGuard {
            hdc,
            prev: prev_bmp,
        };

        let (bg_b, bg_g, bg_r) = badge_bg_bgr(badge);
        let pixel_count = (size as usize) * (size as usize);
        let pixels = std::slice::from_raw_parts_mut(bits as *mut u8, pixel_count * 4);
        for px in pixels.chunks_exact_mut(4) {
            px[0] = bg_b;
            px[1] = bg_g;
            px[2] = bg_r;
            px[3] = 255;
        }

        let char_count = badge.chars().count();
        let font_height = if char_count >= 3 {
            -(size * 9 / 16)
        } else {
            -(size * 11 / 16)
        };
        let font = CreateFontW(
            font_height,
            0,
            0,
            0,
            FW_BOLD.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET.0 as u32,
            OUT_DEFAULT_PRECIS.0 as u32,
            CLIP_DEFAULT_PRECIS.0 as u32,
            ANTIALIASED_QUALITY.0 as u32,
            (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
            w!("Segoe UI"),
        );
        if font.is_invalid() {
            return None;
        }
        let _font_guard = GdiObjGuard(HGDIOBJ(font.0));
        let prev_font = SelectObject(hdc, HGDIOBJ(font.0));
        let _font_sel_guard = SelectGuard {
            hdc,
            prev: prev_font,
        };

        let _ = SetBkMode(hdc, TRANSPARENT);
        let _ = SetTextColor(hdc, COLORREF(0x00FF_FFFF));

        let mut text_u16: Vec<u16> = badge.encode_utf16().collect();
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: size,
            bottom: size,
        };
        let _ = DrawTextW(
            hdc,
            &mut text_u16,
            &mut rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );
        let _ = GdiFlush();

        // GDI DrawTextW zeroes the alpha byte of pixels it writes. Restore
        // alpha=255 across the badge interior and leave the 4 outermost corner
        // pixels transparent for a subtle rounded-square look.
        let s = size as usize;
        for y in 0..s {
            for x in 0..s {
                let idx = (y * s + x) * 4;
                let is_corner = (x == 0 || x == s - 1) && (y == 0 || y == s - 1);
                if is_corner {
                    pixels[idx] = 0;
                    pixels[idx + 1] = 0;
                    pixels[idx + 2] = 0;
                    pixels[idx + 3] = 0;
                } else {
                    pixels[idx + 3] = 255;
                }
            }
        }

        let mask_bmp = CreateBitmap(size, size, 1, 1, None);
        if mask_bmp.is_invalid() {
            return None;
        }
        let _mask_guard = GdiObjGuard(HGDIOBJ(mask_bmp.0));

        let icon_info = ICONINFO {
            fIcon: TRUE,
            xHotspot: 0,
            yHotspot: 0,
            hbmMask: mask_bmp,
            hbmColor: color_bmp,
        };
        CreateIconIndirect(&icon_info).ok()
    }
}

unsafe fn try_add_icon(hwnd: HWND, state: &mut TrayWindowState) {
    if Shell_NotifyIconW(NIM_ADD, &state.nid).as_bool() {
        state.added = true;
        let _ = KillTimer(hwnd, TIMER_RETRY_ADD);
    } else {
        state.added = false;
        let _ = SetTimer(hwnd, TIMER_RETRY_ADD, RETRY_ADD_MS, None);
    }
}

unsafe fn apply_view(hwnd: HWND, state: &mut TrayWindowState, view: &TrayView) {
    let tip_changed = view.tooltip != state.applied_tooltip;
    let badge_changed = view.badge != state.applied_badge;

    if tip_changed {
        fill_sz_tip(&mut state.nid.szTip, &view.tooltip);
        state.applied_tooltip = view.tooltip.clone();
    }

    if badge_changed {
        if view.badge.is_empty() {
            state.nid.hIcon = state.shield_icon;
            if let Some(old) = state.custom_icon.take() {
                let _ = DestroyIcon(old);
            }
        } else if let Some(new_icon) = render_badge_icon(&view.badge) {
            state.nid.hIcon = new_icon;
            if let Some(old) = state.custom_icon.take() {
                let _ = DestroyIcon(old);
            }
            state.custom_icon = Some(new_icon);
        }
        state.applied_badge = view.badge.clone();
    }

    if !state.added {
        try_add_icon(hwnd, state);
    } else if tip_changed || badge_changed {
        if !Shell_NotifyIconW(NIM_MODIFY, &state.nid).as_bool() {
            try_add_icon(hwnd, state);
        }
    }
}

unsafe fn show_popup_menu(hwnd: HWND) {
    let lines = match shared().lock() {
        Ok(s) => s.view.lines.clone(),
        Err(_) => return,
    };

    let Ok(hmenu) = CreatePopupMenu() else {
        return;
    };

    for (idx, line) in lines.iter().enumerate() {
        let escaped = escape_menu_text(line);
        let wide: Vec<u16> = escaped.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = AppendMenuW(
            hmenu,
            MF_STRING | MF_GRAYED | MF_DISABLED,
            1 + idx,
            PCWSTR(wide.as_ptr()),
        );
    }

    let mut pt = POINT::default();
    let _ = GetCursorPos(&mut pt);

    // Documented Win32 pattern for tray popup menus: bring our hidden window
    // to the foreground before TrackPopupMenu so clicking elsewhere dismisses
    // the menu, then post WM_NULL afterwards.
    let _ = SetForegroundWindow(hwnd);
    let _ = TrackPopupMenu(
        hmenu,
        TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_LEFTALIGN,
        pt.x,
        pt.y,
        0,
        hwnd,
        None,
    );
    let _ = PostMessageW(hwnd, WM_NULL, WPARAM(0), LPARAM(0));
    let _ = DestroyMenu(hmenu);
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_TRAY_CALLBACK => {
            let event = (lparam.0 & 0xFFFF) as u32;
            if event == WM_LBUTTONUP || event == WM_RBUTTONUP || event == WM_CONTEXTMENU {
                show_popup_menu(hwnd);
            }
            LRESULT(0)
        }
        WM_TRAY_UPDATE => {
            let view = shared().lock().ok().map(|s| s.view.clone());
            if let Some(view) = view {
                with_state(hwnd, msg, wparam, |state| apply_view(hwnd, state, &view));
            }
            LRESULT(0)
        }
        WM_TIMER => {
            if wparam.0 == TIMER_RETRY_ADD {
                with_state(hwnd, msg, wparam, |state| {
                    if !state.added {
                        try_add_icon(hwnd, state);
                    }
                });
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => {
            let taskbar_created = TASKBAR_CREATED_MSG.load(Ordering::Relaxed);
            if taskbar_created != 0 && msg == taskbar_created {
                with_state(hwnd, msg, wparam, |state| {
                    state.added = false;
                    try_add_icon(hwnd, state);
                });
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
    }
}

fn run_windows_tray(device_id: String) {
    unsafe {
        let hinstance = match GetModuleHandleW(PCWSTR::null()) {
            Ok(h) => HINSTANCE(h.0),
            Err(e) => {
                warn!("Failed to get module handle for tray icon: {:?}", e);
                return;
            }
        };

        let class_name = w!("WatchtowerTrayWindowClass");
        let wnd_class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: hinstance,
            lpszClassName: class_name,
            ..Default::default()
        };
        let _ = RegisterClassW(&wnd_class);

        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class_name,
            w!("Watchtower Tray Monitor"),
            WS_OVERLAPPEDWINDOW,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            HWND(std::ptr::null_mut()),
            None,
            hinstance,
            None,
        ) {
            Ok(h) => h,
            Err(e) => {
                warn!("Failed to create message window for tray icon: {:?}", e);
                return;
            }
        };

        let mut icon: Result<HICON, _> = LoadIconW(None, IDI_SHIELD);
        if icon.is_err() {
            icon = LoadIconW(None, IDI_APPLICATION);
        }
        let shield_icon = icon.unwrap_or_default();

        let initial_view = {
            if let Ok(mut s) = shared().lock() {
                s.hwnd = hwnd.0 as isize;
                s.view.clone()
            } else {
                build_tray_view(None)
            }
        };

        let taskbar_created = RegisterWindowMessageW(w!("TaskbarCreated"));
        TASKBAR_CREATED_MSG.store(taskbar_created, Ordering::Relaxed);

        // Explorer runs at medium integrity while a managed client runs as
        // SYSTEM, so UIPI would drop messages from Explorer unless explicitly
        // allowed. Permit only the tray callback and TaskbarCreated.
        let _ = ChangeWindowMessageFilterEx(hwnd, WM_TRAY_CALLBACK, MSGFLT_ALLOW, None);
        if taskbar_created != 0 {
            let _ = ChangeWindowMessageFilterEx(hwnd, taskbar_created, MSGFLT_ALLOW, None);
        }

        let nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: 1001,
            uFlags: NIF_ICON | NIF_TIP | NIF_MESSAGE,
            uCallbackMessage: WM_TRAY_CALLBACK,
            hIcon: shield_icon,
            ..Default::default()
        };

        let mut state = TrayWindowState {
            nid,
            shield_icon,
            custom_icon: None,
            added: false,
            applied_badge: String::new(),
            applied_tooltip: String::new(),
        };

        apply_view(hwnd, &mut state, &initial_view);
        if state.added {
            info!("System Tray icon registered successfully ({})", device_id);
        } else {
            warn!("Shell_NotifyIconW(NIM_ADD) failed; will retry via timer");
        }

        WINDOW_STATE.with(|cell| {
            *cell.borrow_mut() = Some(state);
        });

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, HWND(std::ptr::null_mut()), 0, 0).into() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        if let Ok(mut s) = shared().lock() {
            s.hwnd = 0;
        }

        WINDOW_STATE.with(|cell| {
            if let Some(mut state) = cell.borrow_mut().take() {
                let _ = KillTimer(hwnd, TIMER_RETRY_ADD);
                if state.added {
                    let _ = Shell_NotifyIconW(NIM_DELETE, &state.nid);
                }
                if let Some(old) = state.custom_icon.take() {
                    let _ = DestroyIcon(old);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetGuiResources, GR_GDIOBJECTS};

    #[test]
    fn escape_menu_text_doubles_ampersands() {
        assert_eq!(escape_menu_text("Games & Social"), "Games && Social");
        assert_eq!(escape_menu_text("A&B&C"), "A&&B&&C");
        assert_eq!(escape_menu_text("plain"), "plain");
    }

    #[test]
    fn render_badge_icon_does_not_leak_gdi_objects() {
        let badges = ["0", "5", "15", "45", "1h", "2h", "12h"];

        // Warm up any one-time GDI/font caches before measuring.
        for b in &badges {
            let hicon = render_badge_icon(b).expect("badge icon should render");
            unsafe {
                let _ = DestroyIcon(hicon);
            }
        }

        let before = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        for i in 0..200 {
            let b = badges[i % badges.len()];
            let hicon = render_badge_icon(b).expect("badge icon should render");
            unsafe {
                let _ = DestroyIcon(hicon);
            }
        }
        let after = unsafe { GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS) };
        assert!(
            after <= before,
            "GDI object count grew from {} to {} after 200 renders",
            before,
            after
        );
    }
}
