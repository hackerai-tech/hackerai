//! Secondary task windows and the macOS Dock pending-input badge.
//!
//! Only the trusted main page may open a chat in its own window or set the
//! app-wide badge. A task window is a plain same-origin web page: no capability
//! names a `task-` label, so the compiled ACL denies it every Desktop command
//! and plugin, and the main page stays the sole owner of native transports.
//! Task windows share the default web data store (cookies included) and keep
//! the platform user agent. Their loads and closes never touch main's work.

use tauri::{Manager, Runtime};

use crate::notifications::{is_chat_id, is_trusted_url, is_trusted_webview};

const LABEL_PREFIX: &str = "task-";
const MAX_TASK_WINDOWS: usize = 6;
const WINDOW_SIZE: (f64, f64) = (1100.0, 780.0);
const TITLE_BAR: f64 = 32.0;
const WINDOW_STEP: f64 = 28.0;
const UNAVAILABLE: &str = "Task windows are unavailable for this page";

/// Runs before any page script in every main-frame document, so the website
/// starts in web mode. Neither writable nor configurable, so page code cannot
/// clear or redefine it.
const INIT_SCRIPT: &str = r#"Object.defineProperty(window, "__HACKERAI_TASK_WINDOW__", { value: true, writable: false, configurable: false, enumerable: false });"#;

/// Serializes the count check with window creation so the limit holds.
static OPENING: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowCapabilities {
    task_windows: bool,
    dock_badge: bool,
}

#[tauri::command]
pub(crate) fn desktop_workflow_capabilities<R: Runtime>(
    webview: tauri::Webview<R>,
) -> Result<WorkflowCapabilities, String> {
    if !is_trusted_webview(&webview) {
        return Err(UNAVAILABLE.into());
    }
    Ok(WorkflowCapabilities {
        task_windows: true,
        dock_badge: cfg!(target_os = "macos"),
    })
}

/// Opens `/c/<chat_id>` on the main page's live origin, or focuses the task
/// window already showing it. Async so window creation never runs on the
/// main thread that has to service it.
#[tauri::command]
pub(crate) async fn open_task_window<R: Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    chat_id: String,
) -> Result<(), String> {
    if !is_trusted_webview(&webview) {
        return Err(UNAVAILABLE.into());
    }
    let target = webview
        .url()
        .ok()
        .and_then(|main| task_url(&main, &chat_id))
        .ok_or_else(|| "Invalid task window request".to_string())?;
    open(&app, target)
}

/// `count` is the number of chats waiting for input; 0 clears the badge.
/// A no-op where there is no Dock badge.
#[tauri::command]
pub(crate) fn set_task_badge<R: Runtime>(
    webview: tauri::Webview<R>,
    count: u32,
) -> Result<(), String> {
    if !is_trusted_webview(&webview) {
        return Err(UNAVAILABLE.into());
    }
    apply_badge(&webview, count).map_err(|_| "Could not update the badge".to_string())
}

/// The main document was replaced: its pending-input state is gone.
pub(crate) fn clear_badge<R: Runtime>(main: &tauri::Webview<R>) {
    let _ = apply_badge(main, 0);
}

/// The main window is gone, and with it every native transport: close the task
/// windows so none is stranded and the app can exit, clearing the badge first
/// through a window that still exists.
pub(crate) fn close_for_main<R: Runtime>(app: &tauri::AppHandle<R>) {
    let children = task_windows(app);
    if let Some(child) = children.first() {
        let _ = apply_badge(child.as_ref(), 0);
    }
    for child in children {
        let _ = child.destroy();
    }
}

/// The only URL a task window is opened at: the trusted origin alone (no
/// credentials, query or fragment) plus `/c/` and one percent-encoded segment.
fn task_url(main: &url::Url, chat_id: &str) -> Option<url::Url> {
    if !is_trusted_url(main) || !is_chat_id(chat_id) {
        return None;
    }
    let mut url = url::Url::parse(&main.origin().ascii_serialization()).ok()?;
    url.path_segments_mut()
        .ok()?
        .clear()
        .push("c")
        .push(chat_id);
    let single_segment = url
        .path_segments()
        .is_some_and(|segments| segments.count() == 2);
    (single_segment && url.origin() == main.origin()).then_some(url)
}

/// Main-frame navigation stays on the origin the window was opened at.
fn is_same_origin(origin: &url::Origin, url: &url::Url) -> bool {
    origin.is_tuple() && url.origin() == *origin
}

fn task_windows<R: Runtime>(app: &tauri::AppHandle<R>) -> Vec<tauri::WebviewWindow<R>> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with(LABEL_PREFIX))
        .map(|(_, window)| window)
        .collect()
}

/// The middle of `area` (x, y, width, height), or the next place that hides no title bar.
fn free_position(area: [f64; 4], open: &[(f64, f64)]) -> Option<(f64, f64)> {
    let along = |start: f64, room: f64, step: u8| {
        start + (room.max(0.0) / 2.0 + f64::from(step) * WINDOW_STEP) % (room.max(0.0) + 1.0)
    };
    (0..64)
        .map(|step| {
            let x = along(area[0], area[2] - WINDOW_SIZE.0, step);
            (x, along(area[1], area[3] - WINDOW_SIZE.1 - TITLE_BAR, step))
        })
        .find(|(x, y)| {
            open.iter()
                .all(|at| (at.0 - x).abs().max(y - at.1) >= WINDOW_STEP)
        })
}

fn next_position<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<(f64, f64)> {
    let monitor = app.get_webview_window("main")?.current_monitor().ok()??;
    let scale = monitor.scale_factor();
    let at = monitor.work_area().position.to_logical::<f64>(scale);
    let size = monitor.work_area().size.to_logical::<f64>(scale);
    let mut open = Vec::new();
    for window in task_windows(app) {
        let scale = window.scale_factor().ok()?;
        let at = window.outer_position().ok()?.to_logical::<f64>(scale);
        open.push((at.x, at.y));
    }
    free_position([at.x, at.y, size.width, size.height], &open)
}

fn open<R: Runtime>(app: &tauri::AppHandle<R>, target: url::Url) -> Result<(), String> {
    let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
    let windows = task_windows(app);
    if let Some(existing) = windows.iter().find(|window| {
        window.url().is_ok_and(|mut url| {
            // Message highlighting is represented by a fragment. It is
            // view state, so reopening the same task should focus the
            // existing window instead of creating a duplicate.
            url.set_fragment(None);
            url == target
        })
    }) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    if windows.len() >= MAX_TASK_WINDOWS {
        return Err(format!(
            "Close a task window to open another (limit {MAX_TASK_WINDOWS})"
        ));
    }
    let origin = target.origin();
    let label = format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4().simple());
    let mut builder =
        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::External(target));
    // macOS centers every window without a position, exactly over the last one.
    let covered = cfg!(target_os = "macos") && !windows.is_empty();
    if let Some(Some((x, y))) = covered.then(|| next_position(app)) {
        builder = builder.position(x, y);
    }
    builder
        .title("HackerAI")
        .inner_size(WINDOW_SIZE.0, WINDOW_SIZE.1)
        .min_inner_size(480.0, 400.0)
        .theme(Some(tauri::Theme::Dark))
        .disable_drag_drop_handler()
        .initialization_script(INIT_SCRIPT)
        .on_navigation(move |url| is_same_origin(&origin, url))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map(|_| log::info!("Desktop opened a task window"))
        .map_err(|_| {
            // The error may name the URL, which carries the chat ID.
            log::warn!("Desktop could not create a task window");
            "Could not open a task window".to_string()
        })
}

fn apply_badge<R: Runtime>(webview: &tauri::Webview<R>, count: u32) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        webview
            .window()
            .set_badge_count((count > 0).then_some(i64::from(count)))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, count);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};

    fn parse(url: &str) -> url::Url {
        url::Url::parse(url).expect("url")
    }

    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn task_urls_are_one_encoded_chat_segment_on_the_trusted_main_origin() {
        for (main, chat_id, expected) in [
            (
                "https://hackerai.co/c/current?next=/settings#top",
                "0f8fad5b-d9cb-469f-a165-70867728950e",
                "https://hackerai.co/c/0f8fad5b-d9cb-469f-a165-70867728950e",
            ),
            (
                "http://localhost:3000/settings",
                "legacy chat",
                "http://localhost:3000/c/legacy%20chat",
            ),
            // Credentials on the main URL never reach the task window.
            (
                "https://user:secret@hackerai.co/",
                "release.notes",
                "https://hackerai.co/c/release.notes",
            ),
            // Already-encoded text stays literal, not a dot segment or delimiter.
            (
                "https://hackerai.co/",
                "%2e%2e",
                "https://hackerai.co/c/%252e%252e",
            ),
            (
                "https://hackerai.co/",
                "100%2Fsettings",
                "https://hackerai.co/c/100%252Fsettings",
            ),
            ("https://hackerai.co/", "é", "https://hackerai.co/c/%C3%A9"),
        ] {
            let url = task_url(&parse(main), chat_id).expect(chat_id);
            assert_eq!(url.as_str(), expected, "{main} {chat_id}");
        }
    }

    #[test]
    fn task_urls_reject_unsafe_chat_ids_and_untrusted_main_pages() {
        for chat_id in ["", ".", "..", "a/../settings", "a\\b", "a?b", "a#b", "a\nb"] {
            assert!(
                task_url(&parse("https://hackerai.co/"), chat_id).is_none(),
                "{chat_id:?}"
            );
        }
        for main in [
            "http://hackerai.co/",
            "https://hackerai.co.evil.test/",
            "https://evil.test/",
            "tauri://localhost/",
            "about:blank",
        ] {
            assert!(task_url(&parse(main), "chat").is_none(), "{main}");
        }
    }

    #[test]
    fn task_window_navigation_stays_on_its_origin() {
        let origin = parse("http://localhost:3000/c/chat").origin();
        for (url, allowed) in [
            ("http://localhost:3000/c/other?x=1#y", true),
            ("http://localhost:3000/login", true),
            ("http://localhost:3001/", false),
            ("https://localhost:3000/", false),
            ("http://127.0.0.1:3000/", false),
            ("https://hackerai.co/", false),
            ("https://auth.hackerai.co/", false),
            ("data:text/html,<p>x</p>", false),
            ("about:blank", false),
            ("file:///etc/passwd", false),
        ] {
            assert_eq!(is_same_origin(&origin, &parse(url)), allowed, "{url}");
        }
        let opaque = parse("data:text/html,x").origin();
        assert!(!is_same_origin(&opaque, &parse("data:text/html,x")));
    }

    #[test]
    fn a_new_window_never_hides_an_open_one() {
        // A narrow display, and a laptop to the left with no spare height.
        for area in [[0.0, 25.0, 1280.0, 1055.0], [-1280.0, 25.0, 1280.0, 775.0]] {
            let mut open = Vec::new();
            for _ in 0..MAX_TASK_WINDOWS {
                let (x, y) = free_position(area, &open).expect("a free place");
                let hides = |at: &(f64, f64)| (at.0 - x).abs().max(y - at.1) < 28.0;
                assert!(!open.iter().any(hides) && (y == area[1] || y + 812.0 <= 1080.0));
                assert!(x >= area[0] && x + WINDOW_SIZE.0 <= area[0] + area[2]);
                open.push((x, y));
            }
        }
        assert_eq!(free_position([0.0; 4], &[(0.0, 0.0)]), None);
    }

    fn build_app() -> tauri::App<MockRuntime> {
        mock_builder()
            .invoke_handler(crate::with_authorized_stream_dispatch(
                tauri::generate_handler![
                    desktop_workflow_capabilities,
                    open_task_window,
                    set_task_badge,
                    crate::read_local_file
                ],
            ))
            .build(crate::app_context())
            .unwrap()
    }

    fn window(
        app: &tauri::App<MockRuntime>,
        label: &str,
        page: &str,
    ) -> tauri::WebviewWindow<MockRuntime> {
        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::External(parse(page)))
            .build()
            .unwrap()
    }

    fn invoke(
        window: &tauri::WebviewWindow<MockRuntime>,
        cmd: &str,
        body: Value,
    ) -> Result<Value, String> {
        get_ipc_response(
            window,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "https://hackerai.co/".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
        .map_err(|error| error.to_string())
    }

    fn task_urls(app: &tauri::App<MockRuntime>) -> Vec<String> {
        let mut urls: Vec<_> = task_windows(app.handle())
            .iter()
            .map(|window| window.url().unwrap().to_string())
            .collect();
        urls.sort();
        urls
    }

    // A task window loads the same trusted origin as main, so only its label
    // separates it from main in the compiled ACL. Every privileged command and
    // plugin, including the stream and PTY transports, must stay denied.
    #[test]
    fn compiled_acl_gives_task_windows_no_desktop_commands_or_plugins() {
        let app = build_app();
        let main = window(&app, "main", "https://hackerai.co/");
        let task = window(&app, "task-acl", "https://hackerai.co/c/chat");

        assert_eq!(
            invoke(&main, "desktop_workflow_capabilities", json!({})).unwrap(),
            json!({ "taskWindows": true, "dockBadge": cfg!(target_os = "macos") })
        );
        for (cmd, body) in [
            ("desktop_workflow_capabilities", json!({})),
            ("open_task_window", json!({ "chatId": "other" })),
            ("set_task_badge", json!({ "count": 1 })),
            ("read_local_file", json!({ "path": "/etc/hosts" })),
            (crate::AUTHORIZED_STREAM_COMMAND, json!({})),
            (crate::AUTHORIZED_PTY_CREATE_COMMAND, json!({})),
            ("execute_authorized_pty_input", json!({})),
            ("cancel_stream_command", json!({ "commandId": "x" })),
            ("agent_notification_permission", json!({ "request": true })),
            ("set_keep_awake_enabled", json!({ "enabled": false })),
            (
                "plugin:event|listen",
                json!({ "event": "x", "target": { "kind": "Any" }, "handler": 0 }),
            ),
            (
                "plugin:opener|open_url",
                json!({ "url": "https://example.com/" }),
            ),
            ("plugin:dialog|open", json!({})),
        ] {
            let denial = invoke(&task, cmd, body).unwrap_err();
            assert!(denial.contains("not allowed"), "{cmd}: {denial}");
        }
        assert_eq!(task_urls(&app), ["https://hackerai.co/c/chat"]);
    }

    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn main_opens_one_bounded_window_per_chat_on_its_live_origin() {
        let app = build_app();
        let main = window(&app, "main", "http://localhost:3000/c/current?x=1");

        invoke(
            &main,
            "open_task_window",
            json!({ "chatId": "legacy chat" }),
        )
        .unwrap();
        // Reopening focuses the existing window instead of adding another.
        invoke(
            &main,
            "open_task_window",
            json!({ "chatId": "legacy chat" }),
        )
        .unwrap();
        assert_eq!(task_urls(&app), ["http://localhost:3000/c/legacy%20chat"]);
        assert!(task_windows(app.handle())
            .iter()
            .all(|window| window.label().starts_with(LABEL_PREFIX) && window.label() != "main"));

        for chat_id in ["", "..", "chat/../settings", "https://evil.test/c/x"] {
            assert!(
                invoke(&main, "open_task_window", json!({ "chatId": chat_id })).is_err(),
                "{chat_id:?}"
            );
        }
        assert_eq!(task_urls(&app).len(), 1);

        for index in 1..MAX_TASK_WINDOWS {
            invoke(
                &main,
                "open_task_window",
                json!({ "chatId": format!("chat-{index}") }),
            )
            .unwrap();
        }
        assert_eq!(task_urls(&app).len(), MAX_TASK_WINDOWS);
        assert!(invoke(
            &main,
            "open_task_window",
            json!({ "chatId": "one-too-many" })
        )
        .is_err());
        // At the limit, an open chat can still be focused.
        invoke(&main, "open_task_window", json!({ "chatId": "chat-1" })).unwrap();
        assert_eq!(task_urls(&app).len(), MAX_TASK_WINDOWS);
    }

    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn reopening_a_task_ignores_an_existing_message_fragment() {
        let app = build_app();
        let main = window(&app, "main", "http://localhost:3000/c/current");
        let existing = window(
            &app,
            "task-with-fragment",
            "http://localhost:3000/c/chat#message=message-1",
        );

        invoke(&main, "open_task_window", json!({ "chatId": "chat" })).unwrap();

        assert_eq!(task_windows(app.handle()).len(), 1);
        assert_eq!(
            existing.url().unwrap().as_str(),
            "http://localhost:3000/c/chat#message=message-1"
        );
    }

    #[test]
    fn badge_accepts_only_nonnegative_counts_from_main() {
        let app = build_app();
        let main = window(&app, "main", "https://hackerai.co/");
        for count in [json!(3), json!(0), json!(u32::MAX)] {
            assert_eq!(
                invoke(&main, "set_task_badge", json!({ "count": count })).unwrap(),
                Value::Null,
                "{count}"
            );
        }
        for count in [json!(-1), json!(1.5), json!("2"), json!(null)] {
            assert!(
                invoke(&main, "set_task_badge", json!({ "count": count })).is_err(),
                "{count}"
            );
        }
    }

    // The label alone is not trust: main must still be on a trusted origin.
    // Whether the ACL or the command's live-URL check rejects it, neither
    // may let the request through.
    #[test]
    fn main_on_an_untrusted_page_cannot_open_windows_or_set_the_badge() {
        for page in [
            "https://evil.test/",
            "http://hackerai.co/",
            "tauri://localhost/",
        ] {
            let app = build_app();
            let main = window(&app, "main", page);
            for (cmd, body) in [
                ("desktop_workflow_capabilities", json!({})),
                ("open_task_window", json!({ "chatId": "chat" })),
                ("set_task_badge", json!({ "count": 1 })),
            ] {
                let error = invoke(&main, cmd, body).unwrap_err();
                assert!(
                    error.contains(UNAVAILABLE) || error.contains("not allowed"),
                    "{page} {cmd}: {error}"
                );
            }
            assert!(task_urls(&app).is_empty(), "{page}");
        }
    }
}
