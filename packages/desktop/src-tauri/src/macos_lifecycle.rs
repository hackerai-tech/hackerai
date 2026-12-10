//! macOS window visibility (occlusion, miniaturize, app hide) and sleep/wake
//! lifecycle observers.
//!
//! Tracks whether the main window is actually visible to the user so the
//! webview can throttle background work when occluded, minimized, or hidden,
//! and retires pooled HTTP/TLS authorization clients on system wake so
//! post-wake requests never hit half-open sockets.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Once, OnceLock};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObjectProtocol, ProtocolObject};
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSApplication, NSApplicationDidHideNotification, NSApplicationDidUnhideNotification, NSWindow,
    NSWindowDidChangeOcclusionStateNotification, NSWindowDidDeminiaturizeNotification,
    NSWindowDidMiniaturizeNotification, NSWindowOcclusionState, NSWorkspace,
    NSWorkspaceDidWakeNotification, NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue};
use tauri::{Emitter, Manager};

const WINDOW_VISIBILITY_EVENT: &str = "desktop-window-visibility";
const SYSTEM_WAKE_EVENT: &str = "desktop-system-wake";

static WINDOW_VISIBLE: AtomicBool = AtomicBool::new(true);
static INSTALLED: Once = Once::new();

type ObserverToken = Retained<ProtocolObject<dyn NSObjectProtocol>>;

struct RetainedObservers(#[allow(dead_code)] Vec<ObserverToken>);
// SAFETY: Populated once during main-thread setup and retained in a static
// root for the lifetime of the process so `NSNotificationCenter` observers
// remain active and macOS `leaks` reports 0 leaks. Never accessed again.
unsafe impl Send for RetainedObservers {}
unsafe impl Sync for RetainedObservers {}

static OBSERVERS: OnceLock<RetainedObservers> = OnceLock::new();

#[derive(Clone, serde::Serialize)]
struct WindowVisibilityPayload {
    visible: bool,
}

pub(crate) fn window_visible() -> bool {
    WINDOW_VISIBLE.load(Ordering::Acquire)
}

fn compute_visibility(minimized: bool, app_hidden: bool, occlusion_visible: bool) -> bool {
    !minimized && !app_hidden && occlusion_visible
}

fn current_window_visible(app: &tauri::AppHandle, mtm: MainThreadMarker) -> Option<bool> {
    let window = app.get_webview_window("main")?;
    let ns_window_ptr = window.ns_window().ok()? as *const NSWindow;
    if ns_window_ptr.is_null() {
        return None;
    }
    // SAFETY: `ns_window_ptr` comes from Tauri's live main window and we are
    // running on the main thread (`mtm`), matching AppKit's requirements.
    let ns_window = unsafe { &*ns_window_ptr };
    let minimized = ns_window.isMiniaturized();
    let occlusion_visible = ns_window
        .occlusionState()
        .contains(NSWindowOcclusionState::Visible);
    let app_hidden = NSApplication::sharedApplication(mtm).isHidden();
    Some(compute_visibility(minimized, app_hidden, occlusion_visible))
}

fn update_window_visibility(app: &tauri::AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(visible) = current_window_visible(app, mtm) else {
        return;
    };
    let previous = WINDOW_VISIBLE.swap(visible, Ordering::AcqRel);
    if previous == visible {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if crate::notifications::is_trusted_webview(window.as_ref()) {
        let _ = app.emit_to(
            "main",
            WINDOW_VISIBILITY_EVENT,
            WindowVisibilityPayload { visible },
        );
    }
}

/// Registers macOS window occlusion/minimize/hide and system sleep/wake
/// observers once during app setup on the main thread.
pub(crate) fn install(app: &tauri::App) {
    let handle = app.handle().clone();
    INSTALLED.call_once(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            log::warn!("macOS lifecycle observers skipped: setup not on main thread");
            return;
        };
        let Some(window) = handle.get_webview_window("main") else {
            log::warn!("macOS lifecycle observers skipped: main window unavailable");
            return;
        };

        if let Some(visible) = current_window_visible(&handle, mtm) {
            WINDOW_VISIBLE.store(visible, Ordering::Release);
        }

        let ns_window_obj = window.ns_window().ok().and_then(|ptr| {
            let ptr = ptr as *const AnyObject;
            // SAFETY: Valid NSWindow pointer owned by Tauri's main window on
            // the main thread during observer registration.
            unsafe { ptr.as_ref() }
        });
        let ns_app = NSApplication::sharedApplication(mtm);
        let ns_app_obj: &AnyObject = ns_app.as_ref();

        let center = NSNotificationCenter::defaultCenter();
        let main_queue = NSOperationQueue::mainQueue();
        let mut tokens: Vec<ObserverToken> = Vec::with_capacity(7);

        let window_notifications = unsafe {
            [
                NSWindowDidChangeOcclusionStateNotification,
                NSWindowDidMiniaturizeNotification,
                NSWindowDidDeminiaturizeNotification,
            ]
        };
        for name in window_notifications {
            let app_handle = handle.clone();
            let block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
                update_window_visibility(&app_handle);
            });
            // SAFETY: Valid notification name, optional main NSWindow filter,
            // main queue, and Send-safe RcBlock.
            let token = unsafe {
                center.addObserverForName_object_queue_usingBlock(
                    Some(name),
                    ns_window_obj,
                    Some(&main_queue),
                    &block,
                )
            };
            tokens.push(token);
        }

        let app_notifications = unsafe {
            [
                NSApplicationDidHideNotification,
                NSApplicationDidUnhideNotification,
            ]
        };
        for name in app_notifications {
            let app_handle = handle.clone();
            let block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
                update_window_visibility(&app_handle);
            });
            // SAFETY: Valid notification name, NSApplication filter, main queue,
            // and Send-safe RcBlock.
            let token = unsafe {
                center.addObserverForName_object_queue_usingBlock(
                    Some(name),
                    Some(ns_app_obj),
                    Some(&main_queue),
                    &block,
                )
            };
            tokens.push(token);
        }

        let workspace_center = NSWorkspace::sharedWorkspace().notificationCenter();

        let sleep_block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            log::info!("macOS system will sleep");
        });
        // SAFETY: Valid NSWorkspace sleep notification and Send-safe RcBlock.
        let sleep_token = unsafe {
            workspace_center.addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceWillSleepNotification),
                None,
                Some(&main_queue),
                &sleep_block,
            )
        };
        tokens.push(sleep_token);

        let wake_handle = handle.clone();
        let wake_block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            log::info!("macOS system did wake; retiring pooled authorization clients");
            crate::authorization_client::retire_all();
            if let Some(window) = wake_handle.get_webview_window("main") {
                if crate::notifications::is_trusted_webview(window.as_ref()) {
                    let _ = wake_handle.emit_to("main", SYSTEM_WAKE_EVENT, serde_json::json!({}));
                }
            }
        });
        // SAFETY: Valid NSWorkspace wake notification and Send-safe RcBlock.
        let wake_token = unsafe {
            workspace_center.addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceDidWakeNotification),
                None,
                Some(&main_queue),
                &wake_block,
            )
        };
        tokens.push(wake_token);

        let _ = OBSERVERS.set(RetainedObservers(tokens));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visibility_requires_unminimized_unhidden_and_unoccluded() {
        assert!(compute_visibility(false, false, true));
        assert!(!compute_visibility(true, false, true));
        assert!(!compute_visibility(false, true, true));
        assert!(!compute_visibility(false, false, false));
        assert!(!compute_visibility(true, true, false));
    }
}
