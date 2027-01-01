mod authorization_client;
// Unpooled connector helper remains for diagnostic unit tests now that all
// authorization operations share pooled clients.
#[allow(dead_code)]
mod authorization_connector_diagnostics;
mod authorization_response_diagnostics;
mod authorization_send_diagnostics;
mod child_environment;
mod command_stdin;
mod environment_identity;
#[cfg(test)]
mod file_acl_tests;
#[cfg(test)]
mod file_read_tests;
mod file_save;
mod keep_awake;
mod lifecycle_diagnostics;
#[cfg(target_os = "macos")]
mod macos_lifecycle;
mod notifications;
mod platform;
mod pty;
mod stream_lifecycle;
mod stream_utf8;
mod task_windows;
mod update_safety;
#[cfg(test)]
mod update_safety_tests;
#[cfg(test)]
mod updater_tests;
#[cfg(windows)]
mod windows_stream_job;

use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, OpenOptions as CapOpenOptions};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri_plugin_updater::UpdaterExt;
#[cfg(any(debug_assertions, test))]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const UPDATE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60); // 24 hours
const DESKTOP_AUTH_STATE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_PENDING_DESKTOP_AUTH_STATES: usize = 16;

/// Port for the local dev auth callback server (0 = not started)
static DEV_AUTH_PORT: AtomicU16 = AtomicU16::new(0);

struct PendingDesktopAuthStates(std::sync::Mutex<HashMap<String, SystemTime>>);
struct SelectedLocalFiles(std::sync::Mutex<HashSet<PathBuf>>);

fn generate_desktop_auth_state() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn prune_expired_auth_states(states: &mut HashMap<String, SystemTime>, now: SystemTime) {
    states.retain(|_, expires_at| *expires_at > now);
    while states.len() >= MAX_PENDING_DESKTOP_AUTH_STATES {
        if let Some(oldest_key) = states
            .iter()
            .min_by_key(|(_, expires_at)| *expires_at)
            .map(|(state, _)| state.clone())
        {
            states.remove(&oldest_key);
        } else {
            break;
        }
    }
}

/// Get the dev auth callback port (0 if not running in dev mode)
#[tauri::command]
fn get_dev_auth_port() -> u16 {
    DEV_AUTH_PORT.load(Ordering::Relaxed)
}

#[tauri::command]
fn prepare_desktop_auth_state(
    pending_states: tauri::State<'_, PendingDesktopAuthStates>,
) -> Result<String, String> {
    let state = generate_desktop_auth_state();
    let now = SystemTime::now();
    let expires_at = now + DESKTOP_AUTH_STATE_TTL;
    let mut states = pending_states
        .0
        .lock()
        .map_err(|_| "desktop auth state lock poisoned".to_string())?;
    prune_expired_auth_states(&mut states, now);
    states.insert(state.clone(), expires_at);
    Ok(state)
}

/// Write only after the user selects a destination in the native save dialog.
/// No path supplied by the webview is accepted as a write destination.
#[tauri::command]
async fn save_file_with_dialog(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    filename: String,
    content: String,
) -> Result<Option<String>, String> {
    save_report_with_dialog(app, window, filename, content.into_bytes()).await
}

#[tauri::command]
async fn save_binary_file_with_dialog(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    filename: String,
    content_base64: String,
) -> Result<Option<String>, String> {
    if content_base64.len() > 24 * 1024 * 1024 {
        return Err("Report is too large".to_string());
    }
    let bytes = tokio::task::spawn_blocking(move || {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD
            .decode(content_base64)
            .map_err(|_| "Invalid report encoding".to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    save_report_with_dialog(app, window, filename, bytes).await
}

#[tauri::command]
async fn open_downloads_folder(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        let path = app
            .path()
            .download_dir()
            .map_err(|error| error.to_string())?;
        app.opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn save_report_with_dialog(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    filename: String,
    content: Vec<u8>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    tokio::task::spawn_blocking(move || {
        let _operation = update_safety::UPDATE_GATE.operation()?;
        let suggested_name = Path::new(&filename)
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| "Invalid filename".to_string())?;
        let mut dialog = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(suggested_name);
        if let Ok(downloads) = app.path().download_dir() {
            dialog = dialog.set_directory(downloads);
        }
        let Some(selected) = dialog.blocking_save_file() else {
            return Ok(None);
        };
        let path = selected.into_path().map_err(|error| error.to_string())?;
        file_save::save_bytes(&path, &content).map_err(|error| error.to_string())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalFileMetadata {
    path: String,
    name: String,
    media_type: String,
    size: u64,
    last_modified: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalFileData {
    path: String,
    name: String,
    media_type: String,
    size: u64,
    last_modified: u64,
    base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalTextFileData {
    path: String,
    name: String,
    media_type: String,
    size: u64,
    last_modified: u64,
    content: String,
}

#[tauri::command]
async fn pick_local_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    tokio::task::spawn_blocking(move || {
        let selected = app
            .dialog()
            .file()
            .set_parent(&window)
            .blocking_pick_files()
            .unwrap_or_default();
        let mut paths = Vec::with_capacity(selected.len());
        let selected_files = app.state::<SelectedLocalFiles>();
        let mut grants = selected_files
            .0
            .lock()
            .map_err(|_| "Selected file lock poisoned".to_string())?;
        for selected_path in selected {
            let path = selected_path
                .into_path()
                .map_err(|error| error.to_string())?;
            let canonical = fs::canonicalize(&path).map_err(|error| error.to_string())?;
            if !canonical.is_file() {
                return Err("Selected path is not a file".to_string());
            }
            grants.insert(canonical);
            paths.push(path.to_string_lossy().into_owned());
        }
        Ok(paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn selected_file_path(grants: &SelectedLocalFiles, path: &str) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path).map_err(|_| "File is no longer available")?;
    if !grants
        .0
        .lock()
        .map_err(|_| "Selected file lock poisoned".to_string())?
        .contains(&canonical)
    {
        return Err("Select this file in the Desktop picker first".to_string());
    }
    Ok(canonical)
}

fn guess_media_type(path: &std::path::Path) -> String {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" => "text/typescript",
        "css" => "text/css",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        _ => "application/octet-stream",
    }
    .to_string()
}

#[tauri::command]
async fn get_local_file_metadata<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<LocalFileMetadata, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let grants = app.state::<SelectedLocalFiles>();
        let path_buf = selected_file_path(&grants, &path)?;
        local_file_metadata(&path, &path_buf)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn local_file_metadata(path: &str, path_buf: &Path) -> Result<LocalFileMetadata, String> {
    let metadata = fs::metadata(&path_buf).map_err(|e| format!("Metadata error: {}", e))?;
    if !metadata.is_file() {
        return Err("Selected path is not a file".to_string());
    }

    let name = path_buf
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_string();
    let last_modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);

    Ok(LocalFileMetadata {
        path: path.to_string(),
        name,
        media_type: guess_media_type(&path_buf),
        size: metadata.len(),
        last_modified,
    })
}

fn sanitize_generated_text_segment(value: &str, fallback: &str) -> String {
    let sanitized = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect::<String>();
    let trimmed = sanitized.trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn generated_text_attachment_path(
    app: &tauri::AppHandle,
    attachment_id: &str,
    file_name: &str,
    create_dir: bool,
) -> Result<PathBuf, String> {
    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("App data dir error: {}", e))?
        .join("generated-text-attachments")
        .join(sanitize_generated_text_segment(attachment_id, "attachment"));

    if create_dir {
        fs::create_dir_all(&base_dir).map_err(|e| format!("Directory error: {}", e))?;
    }

    Ok(base_dir.join(sanitize_generated_text_segment(
        file_name,
        "pasted_content.txt",
    )))
}

#[tauri::command]
async fn write_generated_text_attachment(
    app: tauri::AppHandle,
    attachment_id: String,
    file_name: String,
    content: String,
) -> Result<LocalFileMetadata, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = update_safety::UPDATE_GATE.operation()?;
        let path = generated_text_attachment_path(&app, &attachment_id, &file_name, true)?;
        fs::write(&path, content.as_bytes()).map_err(|e| format!("Write error: {}", e))?;
        local_file_metadata(&path.to_string_lossy(), &path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_generated_text_attachment(
    app: tauri::AppHandle,
    attachment_id: String,
    file_name: String,
) -> Result<LocalTextFileData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = generated_text_attachment_path(&app, &attachment_id, &file_name, false)?;
        let metadata = local_file_metadata(&path.to_string_lossy(), &path)?;
        let content =
            fs::read_to_string(&metadata.path).map_err(|e| format!("Read error: {}", e))?;

        Ok(LocalTextFileData {
            path: metadata.path,
            name: metadata.name,
            media_type: metadata.media_type,
            size: metadata.size,
            last_modified: metadata.last_modified,
            content,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn remove_generated_text_attachment_at(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Remove error: {}", error)),
    }
    // Remove the empty `<attachment_id>` directory when no sibling files remain.
    if let Some(parent) = path.parent() {
        let _ = fs::remove_dir(parent);
    }
    Ok(())
}

#[tauri::command]
async fn remove_generated_text_attachment(
    app: tauri::AppHandle,
    attachment_id: String,
    file_name: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = update_safety::UPDATE_GATE.operation()?;
        let path = generated_text_attachment_path(&app, &attachment_id, &file_name, false)?;
        remove_generated_text_attachment_at(&path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_local_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<LocalFileData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let grants = app.state::<SelectedLocalFiles>();
        read_local_file_data(path, None, &grants)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_local_preview_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
) -> Result<LocalFileData, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let grants = app.state::<SelectedLocalFiles>();
        read_local_file_data(path, Some(10 * 1024 * 1024), &grants)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_local_file_data(
    path: String,
    max_bytes: Option<u64>,
    grants: &SelectedLocalFiles,
) -> Result<LocalFileData, String> {
    use base64::Engine;
    use std::io::Read;

    let selected_path = selected_file_path(grants, &path)?;
    let metadata = local_file_metadata(&path, &selected_path)?;
    let bytes = if let Some(limit) = max_bytes {
        let limit = limit.min(10 * 1024 * 1024);
        if metadata.size > limit {
            return Err("File exceeds preview limit".into());
        }
        let file = fs::File::open(&selected_path).map_err(|_| "File is no longer available")?;
        let mut bytes = Vec::new();
        file.take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read file")?;
        if bytes.len() as u64 > limit {
            return Err("File exceeds preview limit".into());
        }
        bytes
    } else {
        fs::read(&selected_path).map_err(|e| format!("Read error: {}", e))?
    };

    Ok(LocalFileData {
        path: metadata.path,
        name: metadata.name,
        media_type: metadata.media_type,
        size: metadata.size,
        last_modified: metadata.last_modified,
        base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

#[cfg(test)]
mod local_preview_tests {
    use super::*;

    #[test]
    fn preview_requires_picker_grant_and_rejects_oversized_or_missing_files() {
        let path = std::env::temp_dir().join(format!(
            "hackerai-preview-{}-{}.txt",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::write(&path, b"local preview").unwrap();
        let name = path.to_string_lossy().into_owned();
        let grants = SelectedLocalFiles(std::sync::Mutex::new(HashSet::new()));
        assert!(selected_file_path(&grants, &name).is_err());
        assert!(read_local_file_data(name.clone(), Some(1024), &grants).is_err());
        grants
            .0
            .lock()
            .unwrap()
            .insert(fs::canonicalize(&path).unwrap());
        let result = read_local_file_data(name.clone(), Some(1024), &grants).unwrap();
        assert_eq!(result.base64, "bG9jYWwgcHJldmlldw==");
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(10 * 1024 * 1024 + 1)
            .unwrap();
        assert!(
            matches!(read_local_file_data(name.clone(), Some(10 * 1024 * 1024), &grants), Err(e) if e == "File exceeds preview limit")
        );
        fs::remove_file(&path).unwrap();
        assert!(read_local_file_data(name, Some(1024), &grants).is_err());
    }
}

#[cfg(test)]
#[derive(Serialize)]
struct ExecResponse {
    stdout: String,
    stderr: String,
    exit_code: i32,
}

#[cfg(test)]
async fn wait_with_output_or_kill_on_timeout(
    mut child: tokio::process::Child,
    timeout: Duration,
    timeout_ms: u64,
) -> Result<std::process::Output, String> {
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture stdout".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture stderr".to_string())?;
    let child_pid = child.id();
    let started_at = tokio::time::Instant::now();

    let stdout_task = tokio::spawn(async move {
        let mut output = Vec::new();
        stdout.read_to_end(&mut output).await.map(|_| output)
    });
    let stderr_task = tokio::spawn(async move {
        let mut output = Vec::new();
        stderr.read_to_end(&mut output).await.map(|_| output)
    });

    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(e)) => {
            stdout_task.abort();
            stderr_task.abort();
            return Err(format!("Process error: {}", e));
        }
        Err(_) => {
            platform::graceful_kill(&mut child).await;
            stdout_task.abort();
            stderr_task.abort();
            return Err(format!("Command timed out after {}ms", timeout_ms));
        }
    };

    let stdout_abort = stdout_task.abort_handle();
    let stderr_abort = stderr_task.abort_handle();
    let remaining = timeout
        .checked_sub(started_at.elapsed())
        .unwrap_or_else(|| Duration::from_millis(0));
    let drain_timeout = if remaining.is_zero() {
        Duration::from_millis(1)
    } else {
        remaining
    };

    let drain_result = tokio::time::timeout(drain_timeout, async {
        let stdout = match stdout_task.await {
            Ok(Ok(output)) => output,
            _ => Vec::new(),
        };
        let stderr = match stderr_task.await {
            Ok(Ok(output)) => output,
            _ => Vec::new(),
        };
        (stdout, stderr)
    })
    .await;

    let (stdout, stderr) = match drain_result {
        Ok(output) => output,
        Err(_) => {
            if let Some(pid) = child_pid {
                let _ = platform::cancel_process_tree(pid).await;
            }
            stdout_abort.abort();
            stderr_abort.abort();
            return Err(format!("Command timed out after {}ms", timeout_ms));
        }
    };

    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

#[derive(Deserialize)]
struct FileReadRequest {
    path: String,
    range_start: Option<u64>,
    range_end: Option<i64>,
    max_full_bytes: Option<u64>,
    max_result_bytes: Option<usize>,
}

#[derive(Deserialize)]
struct FileWriteRequest {
    path: String,
    content: String,
    allowed_root: Option<String>,
    #[serde(default)]
    is_base64: bool,
}

#[derive(Deserialize)]
struct FileRemoveRequest {
    path: String,
}

#[derive(Deserialize)]
struct FileAppendRequest {
    path: String,
    content: String,
    allowed_root: Option<String>,
    #[serde(default)]
    is_base64: bool,
}

#[derive(Deserialize)]
struct FileListRequest {
    path: String,
}

#[derive(Deserialize)]
struct FileStatRequest {
    path: String,
}

#[inline]
fn count_newlines_swar(bytes: &[u8]) -> u64 {
    const MASK_0A: u64 = 0x0a0a_0a0a_0a0a_0a0a;
    const MASK_7F: u64 = 0x7f7f_7f7f_7f7f_7f7f;
    let mut count = 0u64;
    let mut chunks = bytes.chunks_exact(8);
    for chunk in &mut chunks {
        let word = u64::from_ne_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        let xored = word ^ MASK_0A;
        // Borrow-free per-byte zero check: bit 7 is 1 iff the byte is 0x00.
        let matches = !(((xored & MASK_7F) + MASK_7F) | xored | MASK_7F);
        count += matches.count_ones() as u64;
    }
    for &b in chunks.remainder() {
        if b == b'\n' {
            count += 1;
        }
    }
    count
}

fn find_nth_newline_end(bytes: &[u8], target_newlines: u64) -> Option<usize> {
    if target_newlines == 0 {
        return Some(0);
    }
    let mut seen = 0u64;
    let mut offset = 0usize;
    const BLOCK: usize = 4096;
    while offset < bytes.len() {
        let end = (offset + BLOCK).min(bytes.len());
        let block = &bytes[offset..end];
        let in_block = count_newlines_swar(block);
        if seen + in_block >= target_newlines {
            for (idx, &b) in block.iter().enumerate() {
                if b == b'\n' {
                    seen += 1;
                    if seen == target_newlines {
                        return Some(offset + idx + 1);
                    }
                }
            }
        }
        seen += in_block;
        offset = end;
    }
    None
}

fn count_lines_in_slice(bytes: &[u8]) -> u64 {
    if bytes.is_empty() {
        return 0;
    }
    let mut lines = count_newlines_swar(bytes);
    if *bytes.last().unwrap() != b'\n' {
        lines += 1;
    }
    lines
}

fn count_file_lines_from_reader<R: std::io::Read>(
    reader: &mut R,
    initial_bytes: &[u8],
) -> Result<u64, String> {
    let mut lines = count_newlines_swar(initial_bytes);
    let mut last_byte = initial_bytes.last().copied();
    let mut buf = vec![0u8; 256 * 1024];

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Read error: {}", e))?;
        if n == 0 {
            break;
        }
        lines += count_newlines_swar(&buf[..n]);
        last_byte = Some(buf[n - 1]);
    }

    if let Some(last) = last_byte {
        if last != b'\n' {
            lines += 1;
        }
    }

    Ok(lines)
}

fn count_file_lines_sync(path: &std::path::Path, file_size: u64) -> Result<u64, String> {
    if file_size == 0 {
        return Ok(0);
    }
    let mut file = fs::File::open(path).map_err(|e| format!("Open error: {}", e))?;
    count_file_lines_from_reader(&mut file, &[])
}

fn scoped_mutation_target(path: &Path, allowed_root: &str) -> Result<(Dir, PathBuf), String> {
    let root = Path::new(allowed_root);
    if !root.is_absolute() || !path.is_absolute() {
        return Err("Desktop project file mutations require absolute paths".to_string());
    }

    let relative_path = path.strip_prefix(root).map_err(|_| {
        format!(
            "Path is outside the allowed project folder: {}",
            path.display()
        )
    })?;
    if relative_path.as_os_str().is_empty()
        || relative_path.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err(format!(
            "Path is outside the allowed project folder: {}",
            path.display()
        ));
    }

    let dir = Dir::open_ambient_dir(root, ambient_authority()).map_err(|error| {
        format!(
            "Allowed root error: could not open project folder '{}': {}",
            root.display(),
            error
        )
    })?;
    Ok((dir, relative_path.to_path_buf()))
}

fn open_scoped_mutation_file(
    path: &Path,
    allowed_root: &str,
    append: bool,
) -> Result<cap_std::fs::File, String> {
    let (dir, relative_path) = scoped_mutation_target(path, allowed_root)?;
    if let Some(parent) = relative_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        dir.create_dir_all(parent)
            .map_err(|error| format!("Mkdir error: {}", error))?;
    }

    let mut options = CapOpenOptions::new();
    options.create(true).follow(FollowSymlinks::No);
    if append {
        options.append(true);
    } else {
        options.write(true).truncate(true);
    }

    dir.open_with(&relative_path, &options)
        .map_err(|error| format!("Open error: {}", error))
}

fn open_unscoped_mutation_file(path: &Path, append: bool) -> Result<fs::File, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("Mkdir error: {}", error))?;
    }

    let mut options = fs::OpenOptions::new();
    options.create(true);
    if append {
        options.append(true);
    } else {
        options.write(true).truncate(true);
    }
    options
        .open(path)
        .map_err(|error| format!("Open error: {}", error))
}

fn write_desktop_file(
    path: &Path,
    allowed_root: Option<&str>,
    bytes: &[u8],
    append: bool,
) -> Result<(), String> {
    let _operation = update_safety::UPDATE_GATE.operation()?;
    let allowed_root = allowed_root.filter(|root| !root.trim().is_empty());
    if let Some(allowed_root) = allowed_root {
        let mut file = open_scoped_mutation_file(path, allowed_root, append)?;
        file.write_all(bytes)
            .map_err(|error| format!("Write error: {}", error))?;
        file.flush()
            .map_err(|error| format!("Flush error: {}", error))?;
    } else {
        let mut file = open_unscoped_mutation_file(path, append)?;
        file.write_all(bytes)
            .map_err(|error| format!("Write error: {}", error))?;
        file.flush()
            .map_err(|error| format!("Flush error: {}", error))?;
    }
    Ok(())
}

/// The closed `std::io::ErrorKind` class of a file_stat's own metadata read
/// error, read before the error is formatted. Never a path, errno or text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum FileStatErrorKind {
    PermissionDenied,
    NotADirectory,
    Other,
}

impl FileStatErrorKind {
    fn of(kind: std::io::ErrorKind) -> Self {
        match kind {
            std::io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            std::io::ErrorKind::NotADirectory => Self::NotADirectory,
            _ => Self::Other,
        }
    }
}

/// A desktop file request's exact error string, with the closed class only
/// when it is a file_stat's own metadata read error.
type ObservedFileError = (String, Option<FileStatErrorKind>);

async fn handle_file_stat_req(
    req: FileStatRequest,
) -> Result<serde_json::Value, ObservedFileError> {
    let path = std::path::Path::new(&req.path);

    let payload = match tokio::fs::metadata(path).await {
        Ok(metadata) if metadata.is_file() => serde_json::json!({
            "kind": "file",
            "path": req.path,
            "sizeBytes": metadata.len(),
        }),
        Ok(_) => serde_json::json!({
            "kind": "not_file",
            "path": req.path,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::json!({
            "kind": "missing",
            "path": req.path,
        }),
        Err(error) => {
            let kind = FileStatErrorKind::of(error.kind());
            return Err((format!("Metadata error: {}", error), Some(kind)));
        }
    };

    Ok(payload)
}

/// Appends `bytes` decoded like `String::from_utf8_lossy` without letting `out`
/// grow past `max_len` bytes. A character or replacement that does not fit is
/// left out whole. Returns whether all of `bytes` fit.
fn push_lossy_utf8_within(out: &mut String, bytes: &[u8], max_len: usize) -> bool {
    for chunk in bytes.utf8_chunks() {
        let valid = chunk.valid();
        let remaining = max_len.saturating_sub(out.len());
        if valid.len() > remaining {
            let mut end = remaining;
            while !valid.is_char_boundary(end) {
                end -= 1;
            }
            out.push_str(&valid[..end]);
            return false;
        }
        out.push_str(valid);
        if !chunk.invalid().is_empty() {
            if max_len - out.len() < char::REPLACEMENT_CHARACTER.len_utf8() {
                return false;
            }
            out.push(char::REPLACEMENT_CHARACTER);
        }
    }
    true
}

/// Reads at most `max_bytes` bytes of one line (through `b'\n'` or EOF) into
/// `line`, preventing unbounded memory allocation on multi-GB single-line files.
/// Returns `true` when the line still had unread bytes past `max_bytes`.
fn read_line_bounded_sync<R: std::io::BufRead>(
    reader: &mut R,
    line: &mut Vec<u8>,
    max_bytes: usize,
) -> std::io::Result<bool> {
    line.clear();
    let mut total = 0usize;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(false);
        }
        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let line_chunk_len = newline_pos + 1;
            let allowed = max_bytes.saturating_sub(total);
            if line_chunk_len <= allowed {
                line.extend_from_slice(&available[..line_chunk_len]);
                reader.consume(line_chunk_len);
                return Ok(false);
            } else {
                line.extend_from_slice(&available[..allowed]);
                reader.consume(allowed);
                return Ok(true);
            }
        }
        let allowed = max_bytes.saturating_sub(total);
        if available.len() <= allowed {
            let take = available.len();
            line.extend_from_slice(available);
            total += take;
            reader.consume(take);
            if total == max_bytes {
                let next = reader.fill_buf()?;
                return Ok(!next.is_empty());
            }
        } else {
            line.extend_from_slice(&available[..allowed]);
            reader.consume(allowed);
            return Ok(true);
        }
    }
}

fn validate_file_read_range(
    range_start: u64,
    range_end: i64,
    total_lines: u64,
) -> Result<(), String> {
    if range_end != -1 && range_end < range_start as i64 {
        return Err(format!(
            "Invalid range: start_line ({}) cannot be greater than end_line ({}).",
            range_start, range_end
        ));
    }
    if range_start > total_lines {
        return Err(format!(
            "Invalid start_line: {}. File has {} lines (1-indexed).",
            range_start, total_lines
        ));
    }
    if range_end != -1 && range_end as u64 > total_lines {
        return Err(format!(
            "Invalid end_line: {}. File has {} lines (1-indexed).",
            range_end, total_lines
        ));
    }
    Ok(())
}

fn stream_file_read_range_sync(
    file: fs::File,
    range_start: u64,
    range_end: i64,
    max_result_bytes: usize,
) -> Result<(String, bool), String> {
    use std::io::BufRead;
    let mut reader = std::io::BufReader::with_capacity(256 * 1024, file);
    let mut line_no = 0u64;

    if range_start > 1 {
        let target_skips = range_start - 1;
        while line_no < target_skips {
            let available = reader
                .fill_buf()
                .map_err(|e| format!("Read error: {}", e))?;
            if available.is_empty() {
                break;
            }
            let remaining_skips = target_skips - line_no;
            let in_chunk = count_newlines_swar(available);
            if in_chunk < remaining_skips {
                line_no += in_chunk;
                let len = available.len();
                reader.consume(len);
            } else {
                let mut consumed = available.len();
                for (idx, &byte) in available.iter().enumerate() {
                    if byte == b'\n' {
                        line_no += 1;
                        if line_no == target_skips {
                            consumed = idx + 1;
                            break;
                        }
                    }
                }
                reader.consume(consumed);
            }
        }
    }

    let mut line = Vec::<u8>::new();
    let mut content = String::new();
    let mut truncated = false;

    loop {
        if range_start > 0 && range_end != -1 && line_no >= range_end as u64 {
            break;
        }
        // Check EOF before checking `remaining == 0` so an exact-fit read is
        // never falsely marked truncated.
        let available = reader
            .fill_buf()
            .map_err(|e| format!("Read error: {}", e))?;
        if available.is_empty() {
            break;
        }
        line_no += 1;

        let remaining = max_result_bytes.saturating_sub(content.len());
        if remaining == 0 {
            truncated = true;
            break;
        }
        // Each source byte decodes to at least one output byte, and `+ 4` keeps
        // any valid UTF-8 scalar starting before the cap intact so it is dropped
        // whole rather than turned into a false replacement character.
        let cap = remaining.saturating_add(4);
        let hit_cap = read_line_bounded_sync(&mut reader, &mut line, cap)
            .map_err(|e| format!("Read error: {}", e))?;
        if !push_lossy_utf8_within(&mut content, &line, max_result_bytes) || hit_cap {
            truncated = true;
            break;
        }
    }

    Ok((content, truncated))
}

fn handle_file_read_sync(req: FileReadRequest) -> Result<serde_json::Value, String> {
    use std::io::Read;
    let path = std::path::Path::new(&req.path);
    let metadata = fs::metadata(path).map_err(|e| format!("Metadata error: {}", e))?;
    if !metadata.is_file() {
        return Err("Selected path is not a file".to_string());
    }

    let range_start = req.range_start.unwrap_or(0);
    let range_end = req.range_end.unwrap_or(-1);
    let max_full_bytes = req.max_full_bytes.unwrap_or(1024 * 1024);
    let max_result_bytes = req.max_result_bytes.unwrap_or(1024 * 1024);
    let size_bytes = metadata.len();
    let start_line = if range_start > 0 { range_start } else { 1 };

    // Large file without an explicit line range: count lines in one blocking pass.
    if range_start == 0 && size_bytes > max_full_bytes {
        let total_lines = count_file_lines_sync(path, size_bytes)?;
        return Ok(serde_json::json!({
            "path": req.path,
            "sizeBytes": size_bytes,
            "totalLines": total_lines,
            "tooLarge": true,
        }));
    }

    // Large file with an explicit line range: stream only the requested slice.
    if size_bytes > max_full_bytes {
        let file = fs::File::open(path).map_err(|e| format!("Open error: {}", e))?;
        let (content, truncated) =
            stream_file_read_range_sync(file, range_start, range_end, max_result_bytes)?;
        return Ok(serde_json::json!({
            "path": req.path,
            "sizeBytes": size_bytes,
            "totalLines": 0u64,
            "content": content,
            "startLine": start_line,
            "truncated": truncated,
        }));
    }

    // Explicit range on a 0-byte file: preserve existing validation precedence
    // (range errors before open errors). Unranged 0-byte metadata still runs the
    // bounded read below so virtual files like Linux /proc/version (metadata size
    // 0 with readable content) return their contents instead of empty output.
    if size_bytes == 0 && range_start > 0 {
        validate_file_read_range(range_start, range_end, 0)?;
    }

    // Standard file (<= max_full_bytes): single open() + single read() + in-memory
    // SWAR line count and range slice, avoiding a second open/read round-trip.
    let mut file = fs::File::open(path).map_err(|e| format!("Open error: {}", e))?;
    let mut bytes = Vec::with_capacity((size_bytes as usize).min(1024 * 1024));
    // Read up to 4 extra bytes for zero-metadata virtual files so any valid
    // multi-byte UTF-8 character straddling max_full_bytes stays intact for
    // push_lossy_utf8_within to drop cleanly rather than emitting U+FFFD.
    let read_limit = if size_bytes == 0 {
        max_full_bytes.saturating_add(4)
    } else {
        max_full_bytes.saturating_add(1)
    };
    (&mut file)
        .take(read_limit)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Read error: {}", e))?;

    if (bytes.len() as u64) > max_full_bytes {
        if size_bytes == 0 {
            // Zero-metadata virtual files (e.g. Linux /proc/*) may be huge or
            // unbounded streams; return bounded content without scanning to EOF.
            let cap = usize::try_from(max_full_bytes)
                .unwrap_or(usize::MAX)
                .min(max_result_bytes);
            let mut content = String::new();
            let _ = push_lossy_utf8_within(&mut content, &bytes, cap);
            return Ok(serde_json::json!({
                "path": req.path,
                "sizeBytes": size_bytes,
                "totalLines": 0u64,
                "content": content,
                "startLine": start_line,
                "truncated": true,
            }));
        }
        // File concurrently grew past max_full_bytes between stat and read.
        let total_lines = count_file_lines_from_reader(&mut file, &bytes)?;
        if range_start > 0 {
            validate_file_read_range(range_start, range_end, total_lines)?;
        }
        let fresh_file = fs::File::open(path).map_err(|e| format!("Open error: {}", e))?;
        let (content, truncated) =
            stream_file_read_range_sync(fresh_file, range_start, range_end, max_result_bytes)?;
        return Ok(serde_json::json!({
            "path": req.path,
            "sizeBytes": size_bytes,
            "totalLines": total_lines,
            "content": content,
            "startLine": start_line,
            "truncated": truncated,
        }));
    }

    let total_lines = count_lines_in_slice(&bytes);
    if range_start > 0 {
        validate_file_read_range(range_start, range_end, total_lines)?;
    }

    let slice_start = if range_start > 1 {
        find_nth_newline_end(&bytes, range_start - 1).unwrap_or(bytes.len())
    } else {
        0
    };
    let slice_end = if range_start > 0 && range_end != -1 {
        let target_end_lines = (range_end as u64).saturating_sub(range_start.saturating_sub(1));
        find_nth_newline_end(&bytes[slice_start..], target_end_lines)
            .map(|rel| slice_start + rel)
            .unwrap_or(bytes.len())
    } else {
        bytes.len()
    };

    let (content, truncated) =
        if slice_start == 0 && slice_end == bytes.len() && bytes.len() <= max_result_bytes {
            match String::from_utf8(bytes) {
                Ok(valid) => (valid, false),
                Err(err) => {
                    let raw = err.into_bytes();
                    let mut out = String::with_capacity(raw.len().min(max_result_bytes));
                    let all_fit = push_lossy_utf8_within(&mut out, &raw, max_result_bytes);
                    (out, !all_fit)
                }
            }
        } else {
            let slice = &bytes[slice_start..slice_end];
            if slice.is_empty() {
                (String::new(), false)
            } else if max_result_bytes == 0 {
                (String::new(), true)
            } else {
                let mut out = String::with_capacity(slice.len().min(max_result_bytes));
                let cap = max_result_bytes.saturating_add(4);
                let prefix_len = slice.len().min(cap);
                let hit_cap = prefix_len < slice.len();
                let all_fit =
                    push_lossy_utf8_within(&mut out, &slice[..prefix_len], max_result_bytes);
                (out, !all_fit || hit_cap)
            }
        };

    Ok(serde_json::json!({
        "path": req.path,
        "sizeBytes": size_bytes,
        "totalLines": total_lines,
        "content": content,
        "startLine": start_line,
        "truncated": truncated,
    }))
}

async fn handle_file_read_req(req: FileReadRequest) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || handle_file_read_sync(req))
        .await
        .map_err(|e| format!("Read task failed: {}", e))?
}

#[cfg(test)]
async fn handle_file_read(body: &str) -> Result<String, String> {
    let req: FileReadRequest =
        serde_json::from_str(body).map_err(|e| format!("Invalid JSON: {}", e))?;
    let payload = handle_file_read_req(req).await?;
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

async fn handle_file_write_req(req: FileWriteRequest) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&req.path);
        if req.is_base64 {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&req.content)
                .map_err(|e| format!("Base64 decode error: {}", e))?;
            write_desktop_file(&path, req.allowed_root.as_deref(), &bytes, false)
        } else {
            write_desktop_file(
                &path,
                req.allowed_root.as_deref(),
                req.content.as_bytes(),
                false,
            )
        }
    })
    .await
    .map_err(|e| format!("Write task failed: {}", e))??;

    Ok(serde_json::json!({ "ok": true }))
}

#[cfg(test)]
async fn handle_file_write(body: &str) -> Result<String, String> {
    let req: FileWriteRequest =
        serde_json::from_str(body).map_err(|e| format!("Invalid JSON: {}", e))?;
    let payload = handle_file_write_req(req).await?;
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

async fn handle_file_append_req(req: FileAppendRequest) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(&req.path);
        if req.is_base64 {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&req.content)
                .map_err(|e| format!("Base64 decode error: {}", e))?;
            write_desktop_file(&path, req.allowed_root.as_deref(), &bytes, true)
        } else {
            write_desktop_file(
                &path,
                req.allowed_root.as_deref(),
                req.content.as_bytes(),
                true,
            )
        }
    })
    .await
    .map_err(|e| format!("Append task failed: {}", e))??;

    Ok(serde_json::json!({ "ok": true }))
}

#[cfg(test)]
async fn handle_file_append(body: &str) -> Result<String, String> {
    let req: FileAppendRequest =
        serde_json::from_str(body).map_err(|e| format!("Invalid JSON: {}", e))?;
    let payload = handle_file_append_req(req).await?;
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

async fn handle_file_remove_req(req: FileRemoveRequest) -> Result<serde_json::Value, String> {
    let _operation = update_safety::UPDATE_GATE.operation()?;
    let path = std::path::Path::new(&req.path);

    let metadata = tokio::fs::symlink_metadata(path)
        .await
        .map_err(|e| format!("Remove error: {}", e))?;
    #[cfg(windows)]
    let remove_result = {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        // On Windows, `symlink_metadata().is_dir()` is false for directory
        // symlinks, and `remove_file` fails on them. `remove_dir` unlinks both
        // live and dangling directory symlinks without touching their target.
        if metadata.file_type().is_symlink()
            && (metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0)
        {
            tokio::fs::remove_dir(path).await
        } else if metadata.is_dir() {
            tokio::fs::remove_dir_all(path).await
        } else {
            tokio::fs::remove_file(path).await
        }
    };
    #[cfg(not(windows))]
    let remove_result = if metadata.is_dir() {
        tokio::fs::remove_dir_all(path).await
    } else {
        tokio::fs::remove_file(path).await
    };
    remove_result.map_err(|e| format!("Remove error: {}", e))?;

    Ok(serde_json::json!({ "ok": true }))
}

#[cfg(test)]
async fn handle_file_remove(body: &str) -> Result<String, String> {
    let req: FileRemoveRequest =
        serde_json::from_str(body).map_err(|e| format!("Invalid JSON: {}", e))?;
    let payload = handle_file_remove_req(req).await?;
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

async fn handle_file_list_req(req: FileListRequest) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || {
        let mut entries = Vec::new();
        let dir = fs::read_dir(&req.path).map_err(|e| format!("ReadDir error: {}", e))?;
        for entry_res in dir {
            let entry = entry_res.map_err(|e| format!("Entry error: {}", e))?;
            let name = entry.file_name().to_string_lossy().into_owned();
            entries.push(serde_json::json!({ "name": name }));
        }
        Ok(serde_json::Value::Array(entries))
    })
    .await
    .map_err(|e| format!("List task failed: {}", e))?
}

// ── Tauri IPC Commands ────────────────────────────────────────────────

async fn dispatch_desktop_file_request(
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    dispatch_desktop_file_request_observed(request)
        .await
        .map_err(|(error, _)| error)
}

/// The same single dispatch, keeping a file_stat metadata error's closed
/// class beside its unchanged string.
async fn dispatch_desktop_file_request_observed(
    request: serde_json::Value,
) -> Result<serde_json::Value, ObservedFileError> {
    let request_type = request
        .get("type")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ("Desktop file request is missing a type".to_string(), None))?
        .to_string();

    let unobserved = |error: String| (error, None);
    fn parse_req<T: serde::de::DeserializeOwned>(
        value: serde_json::Value,
    ) -> Result<T, ObservedFileError> {
        serde_json::from_value(value).map_err(|e| (format!("Invalid JSON: {}", e), None))
    }

    match request_type.as_str() {
        "file_stat" => handle_file_stat_req(parse_req(request)?).await,
        "file_read" => handle_file_read_req(parse_req(request)?)
            .await
            .map_err(unobserved),
        "file_write" => handle_file_write_req(parse_req(request)?)
            .await
            .map_err(unobserved),
        "file_append" => handle_file_append_req(parse_req(request)?)
            .await
            .map_err(unobserved),
        "file_remove" => handle_file_remove_req(parse_req(request)?)
            .await
            .map_err(unobserved),
        "file_list" => handle_file_list_req(parse_req(request)?)
            .await
            .map_err(unobserved),
        _ => Err(unobserved(format!(
            "Unsupported desktop file request type: {}",
            request_type
        ))),
    }
}

/// The exact original rejection, as a string. Only with a literal `true`
/// opt-in is a file_stat's own metadata read error instead that same message
/// beside its closed v1 kind; a found or missing path is never a rejection.
fn authorized_file_rejection(
    (error, kind): ObservedFileError,
    include_file_stat_error_kind: &Option<serde_json::Value>,
) -> tauri::ipc::InvokeError {
    let opted_in = *include_file_stat_error_kind == Some(serde_json::Value::Bool(true));
    match kind.filter(|_| opted_in) {
        Some(kind) => tauri::ipc::InvokeError(serde_json::json!({
            "message": error,
            "fileStatError": { "version": 1, "kind": kind },
        })),
        None => tauri::ipc::InvokeError::from(error),
    }
}

#[cfg(test)]
#[tauri::command]
async fn desktop_file_request(request: serde_json::Value) -> Result<serde_json::Value, String> {
    dispatch_desktop_file_request(request).await
}

struct Sha256Writer {
    hasher: sha2::Sha256,
    buf: [u8; 4096],
    len: usize,
}

impl Sha256Writer {
    fn new() -> Self {
        use sha2::Digest;
        Self {
            hasher: sha2::Sha256::new(),
            buf: [0u8; 4096],
            len: 0,
        }
    }

    fn finish(mut self) -> sha2::digest::Output<sha2::Sha256> {
        use sha2::Digest;
        if self.len > 0 {
            self.hasher.update(&self.buf[..self.len]);
            self.len = 0;
        }
        self.hasher.finalize()
    }
}

impl std::io::Write for Sha256Writer {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        use sha2::Digest;
        if data.len() >= self.buf.len() {
            if self.len > 0 {
                self.hasher.update(&self.buf[..self.len]);
                self.len = 0;
            }
            self.hasher.update(data);
            return Ok(data.len());
        }
        if self.len + data.len() > self.buf.len() {
            self.hasher.update(&self.buf[..self.len]);
            self.len = 0;
        }
        self.buf[self.len..self.len + data.len()].copy_from_slice(data);
        self.len += data.len();
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        use sha2::Digest;
        if self.len > 0 {
            self.hasher.update(&self.buf[..self.len]);
            self.len = 0;
        }
        Ok(())
    }
}

fn authorized_message_digest(message: &serde_json::Value) -> Result<String, String> {
    let mut writer = Sha256Writer::new();
    serde_json::to_writer(&mut writer, message)
        .map_err(|_| "Invalid Desktop operation".to_string())?;
    Ok(format!("{:x}", writer.finish()))
}

fn desktop_authorization_endpoint(loaded_url: &url::Url) -> Result<String, String> {
    let origin = loaded_url.origin().ascii_serialization();
    if !validate_origin(&origin) {
        return Err("Desktop origin is not allowed for native authorization".to_string());
    }
    Ok(format!("{origin}/api/desktop/authorized-operation"))
}

/// A finite class of the already validated loaded origin, never its hostname.
fn authorization_origin_class(
    loaded_url: &url::Url,
) -> authorization_send_diagnostics::OriginClass {
    use authorization_send_diagnostics::OriginClass;
    match (
        loaded_url.scheme(),
        loaded_url.host_str(),
        loaded_url.port(),
    ) {
        ("https", Some("hackerai.co"), None) => OriginClass::CanonicalProduction,
        (_, Some("localhost"), _) => OriginClass::Localhost,
        (_, Some(_), _) => OriginClass::OtherAllowed,
        _ => OriginClass::Unknown,
    }
}

/// Parse an optional frontend channel ID. Missing or malformed values only
/// disable diagnostics; they never reject the command.
fn authorization_diagnostic_channel_id(
    value: Option<serde_json::Value>,
) -> Option<tauri::ipc::JavaScriptChannelId> {
    serde_json::from_value(value?).ok()
}

async fn redeem_authorized_message<R: tauri::Runtime>(
    authorization_id: &str,
    message: serde_json::Value,
    window: &tauri::WebviewWindow<R>,
) -> Result<serde_json::Value, String> {
    redeem_authorized_message_observed(
        authorization_id,
        message,
        window,
        authorization_client::Operation::Standard,
        None::<
            fn(
                authorization_send_diagnostics::SendFailureReceipt,
                authorization_send_diagnostics::SendFailureCause,
                authorization_send_diagnostics::SendTransportDetail,
            ),
        >,
        None::<
            fn(
                authorization_response_diagnostics::ResponseRejectionReceipt,
                authorization_response_diagnostics::ResponseMitigationReceipt,
            ),
        >,
        None::<fn(authorization_connector_diagnostics::ConnectorPhaseSnapshot)>,
        None::<fn(authorization_response_diagnostics::ResponseReadSnapshot)>,
        None::<fn(authorization_response_diagnostics::ResponseReadTiming)>,
        false,
        false,
        false,
        false,
        false,
    )
    .await
}

/// `include_read_timing_connector` adds the connector snapshot to a read
/// timing only when the connector and timing observers also exist.
/// `include_connector_tcp_progress` is honored only on Windows beside the
/// connector observer, and only for the send failure's snapshot.
/// `include_connector_tcp_timing`, only beside it, makes a trustworthy
/// `tcp_connected` snapshot v5 with that call's TCP offsets.
/// `include_connector_pool_checkout` likewise, only for the shared Windows
/// stream client. `include_connector_client_retirement`, only beside it, sends
/// that send's v3 snapshot after its lease settles, as v4 with the outcome.
#[allow(clippy::too_many_arguments)]
async fn redeem_authorized_message_observed<R: tauri::Runtime, F, G, H, I, J>(
    authorization_id: &str,
    mut message: serde_json::Value,
    window: &tauri::WebviewWindow<R>,
    operation: authorization_client::Operation,
    send_failure_observer: Option<F>,
    response_rejection_observer: Option<G>,
    connector_phase_observer: Option<H>,
    response_read_observer: Option<I>,
    response_read_timing_observer: Option<J>,
    include_read_timing_connector: bool,
    include_connector_tcp_progress: bool,
    include_connector_tcp_timing: bool,
    include_connector_pool_checkout: bool,
    include_connector_client_retirement: bool,
) -> Result<serde_json::Value, String>
where
    F: FnOnce(
        authorization_send_diagnostics::SendFailureReceipt,
        authorization_send_diagnostics::SendFailureCause,
        authorization_send_diagnostics::SendTransportDetail,
    ),
    G: FnOnce(
        authorization_response_diagnostics::ResponseRejectionReceipt,
        authorization_response_diagnostics::ResponseMitigationReceipt,
    ),
    H: FnOnce(authorization_connector_diagnostics::ConnectorPhaseSnapshot),
    I: FnOnce(authorization_response_diagnostics::ResponseReadSnapshot),
    J: FnOnce(authorization_response_diagnostics::ResponseReadTiming),
{
    use authorization_response_diagnostics::ResponseReadClock;
    if authorization_id.len() != 64
        || !authorization_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Invalid Desktop operation authorization".to_string());
    }
    let fields = message
        .as_object_mut()
        .ok_or_else(|| "Invalid Desktop operation".to_string())?;
    fields.remove("authorizationId");
    fields.remove("operationChannel");
    let digest = authorized_message_digest(&message)?;

    let loaded_url = window
        .url()
        .map_err(|_| "Desktop origin is unavailable".to_string())?;
    let endpoint = desktop_authorization_endpoint(&loaded_url)?;
    let origin_class = authorization_origin_class(&loaded_url);

    let (client, connector_phase, shared_lease) = authorization_client::client(
        operation,
        &endpoint,
        connector_phase_observer,
        include_connector_tcp_progress,
        include_connector_tcp_timing,
        include_connector_pool_checkout,
        include_connector_client_retirement,
    )
    .await
    .map_err(|_| "Desktop authorization client unavailable".to_string())?;
    let request = client
        .post(endpoint)
        .json(&serde_json::json!({ "id": authorization_id, "digest": digest }));
    // This POST's own connector record, installed only while it is sent.
    let send_scope = connector_phase
        .as_ref()
        .map(authorization_connector_diagnostics::ConnectorPhaseReport::scope);
    // Only with the retirement opt-in: sends a held v3 snapshot once this
    // POST's own lease has settled below.
    let lease_settled_connector = connector_phase
        .as_ref()
        .and_then(authorization_connector_diagnostics::ConnectorPhaseReport::after_lease);
    // The same connector record, read again only at the response headers.
    let read_timing_connector = connector_phase
        .as_ref()
        .filter(|_| include_read_timing_connector)
        .map(authorization_connector_diagnostics::ConnectorPhaseReport::probe);
    let send_failure_observer = authorization_connector_diagnostics::with_connector_phase(
        send_failure_observer,
        connector_phase,
    );
    // Read only with the timing, response and read observers; otherwise no
    // clock is read at all.
    let read_clock = ResponseReadClock::start(
        &response_rejection_observer,
        &response_read_observer,
        response_read_timing_observer,
    )
    .map(|clock| clock.with_connector(read_timing_connector));
    let response = authorization_connector_diagnostics::within(
        send_scope,
        authorization_send_diagnostics::observed_send(request, origin_class, send_failure_observer),
    )
    .await;
    let retirement = shared_lease.and_then(|lease| lease.after_send(&response));
    // In the same poll as the failure, before the result is returned.
    if let Some(connector) = lease_settled_connector {
        connector.settle(retirement);
    }
    let response =
        response.map_err(|_| "Desktop operation authorization unavailable".to_string())?;
    // Only a successful send has headers to time; the connector record is
    // copied here, before the body is read or any observer runs.
    let read_timing = read_clock.map(ResponseReadClock::headers_received);
    authorization_response_diagnostics::observed_approval(
        response,
        origin_class,
        response_rejection_observer,
        response_read_observer,
        read_timing,
    )
    .await?;
    // Only server-approved Agent work keeps this computer awake.
    if let Some(keep_awake) = window.try_state::<keep_awake::KeepAwake>() {
        keep_awake.touch();
    }
    Ok(message)
}

fn authorized_operation_type<'a>(
    message: &'a serde_json::Value,
    allowed: &[&str],
) -> Result<&'a str, String> {
    let kind = message
        .get("type")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Desktop operation type is missing".to_string())?;
    if !allowed.contains(&kind) {
        return Err("Desktop operation type is not allowed here".to_string());
    }
    Ok(kind)
}

#[tauri::command]
async fn authorized_desktop_file_request<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    authorization_id: String,
    message: serde_json::Value,
    // Outside the signed message; only literal `true` opts in to a file_stat
    // metadata error's closed kind. Older frontends omit it.
    include_file_stat_error_kind: Option<serde_json::Value>,
) -> Result<serde_json::Value, tauri::ipc::InvokeError> {
    let mut message = redeem_authorized_message(&authorization_id, message, &window).await?;
    let kind = authorized_operation_type(
        &message,
        &[
            "file_stat",
            "file_read",
            "file_write",
            "file_append",
            "file_remove",
            "file_list",
        ],
    )?
    .to_string();
    let obj = message.as_object_mut().ok_or("Invalid Desktop operation")?;
    let path = obj.remove("path").ok_or("File path is missing")?;
    let mut req_map = serde_json::Map::new();
    req_map.insert("type".to_string(), serde_json::Value::String(kind.clone()));
    req_map.insert("path".to_string(), path);
    match kind.as_str() {
        "file_read" => {
            if let Some(serde_json::Value::Array(mut range)) = obj.remove("range") {
                if !range.is_empty() {
                    let first = range.remove(0);
                    req_map.insert("range_start".to_string(), first);
                    if !range.is_empty() {
                        let second = range.remove(0);
                        req_map.insert("range_end".to_string(), second);
                    }
                }
            }
            if let Some(max_full) = obj.remove("maxFullBytes") {
                req_map.insert("max_full_bytes".to_string(), max_full);
            }
            if let Some(max_result) = obj.remove("maxResultBytes") {
                req_map.insert("max_result_bytes".to_string(), max_result);
            }
        }
        "file_write" | "file_append" => {
            if let Some(content) = obj.remove("content") {
                req_map.insert("content".to_string(), content);
            }
            let is_base64 = obj
                .remove("isBase64")
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            req_map.insert("is_base64".to_string(), serde_json::Value::Bool(is_base64));
            if let Some(allowed_root) = obj.remove("allowedRoot") {
                req_map.insert("allowed_root".to_string(), allowed_root);
            }
        }
        _ => {}
    }
    dispatch_desktop_file_request_observed(serde_json::Value::Object(req_map))
        .await
        .map_err(|error| authorized_file_rejection(error, &include_file_stat_error_kind))
}

#[tauri::command]
async fn probe_desktop_file_bridge() -> Result<serde_json::Value, String> {
    dispatch_desktop_file_request(serde_json::json!({ "type": "file_stat", "path": "." })).await
}

use stream_lifecycle::StreamEvent;

type StreamCommandState = std::sync::Arc<stream_lifecycle::StreamLifecycle>;

/// Bounds app exit's wait for streamed command owners to stop their trees.
const EXIT_STREAM_CLEANUP_WAIT: Duration = Duration::from_secs(3);

#[cfg(test)]
#[tauri::command]
async fn execute_command(
    command: String,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    timeout_ms: Option<u64>,
) -> Result<ExecResponse, String> {
    let _operation = update_safety::UPDATE_GATE.operation()?;
    let mut cmd = platform::build_command(&command, cwd.as_deref(), env.as_ref());
    let child = cmd.spawn().map_err(|e| format!("Failed to spawn: {}", e))?;
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30000));
    let timeout_ms = timeout_ms.unwrap_or(30000);
    let output = wait_with_output_or_kill_on_timeout(child, timeout, timeout_ms).await?;
    const MAX_OUTPUT: usize = 1024 * 1024;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout_str = if stdout.len() > MAX_OUTPUT {
        format!(
            "{}... [truncated, {} total bytes]",
            &stdout[..MAX_OUTPUT],
            stdout.len()
        )
    } else {
        stdout.to_string()
    };
    let stderr_str = if stderr.len() > MAX_OUTPUT {
        format!(
            "{}... [truncated, {} total bytes]",
            &stderr[..MAX_OUTPUT],
            stderr.len()
        )
    } else {
        stderr.to_string()
    };
    Ok(ExecResponse {
        stdout: stdout_str,
        stderr: stderr_str,
        exit_code: output.status.code().unwrap_or(-1),
    })
}

#[tauri::command]
fn get_command_stdin_support() -> bool {
    true
}

#[derive(Serialize)]
struct DesktopOsInfo {
    platform: String,
    arch: String,
    release: String,
    hostname: String,
    // Older frontends ignore this; current ones validate it before telemetry
    // and never send it with the registration's fixed OS shape.
    #[serde(skip_serializing_if = "Option::is_none")]
    lifecycle: Option<lifecycle_diagnostics::LifecycleSnapshot>,
}

#[tauri::command]
async fn get_desktop_os_info<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> DesktopOsInfo {
    static OS_RELEASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    // Cache OS version off-thread so Linux never spawns `lsb_release` and
    // macOS never re-parses `SystemVersion.plist` on every challenge.
    let release = if let Some(cached) = OS_RELEASE.get() {
        cached.clone()
    } else {
        tauri::async_runtime::spawn_blocking(|| {
            OS_RELEASE
                .get_or_init(|| os_info::get().version().to_string())
                .clone()
        })
        .await
        .unwrap_or_else(|_| {
            OS_RELEASE
                .get_or_init(|| os_info::get().version().to_string())
                .clone()
        })
    };
    let page_generation = app
        .try_state::<StreamCommandState>()
        .map_or(0, |streams| streams.generation());
    DesktopOsInfo {
        platform: std::env::consts::OS.to_string(),
        arch: arch.to_string(),
        release,
        hostname: gethostname::gethostname().to_string_lossy().into_owned(),
        lifecycle: app
            .try_state::<lifecycle_diagnostics::LifecycleDiagnostics>()
            .map(|diagnostics| diagnostics.snapshot(page_generation)),
    }
}

#[tauri::command]
fn get_desktop_window_visible(window: tauri::WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    {
        let _ = window;
        macos_lifecycle::window_visible()
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false)
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_stream_command(
    state: &StreamCommandState,
    admission: stream_lifecycle::Admission,
    command_id: String,
    command: String,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    stdin: Option<String>,
    stdin_encoding: Option<String>,
    timeout_ms: Option<u64>,
    on_event: tauri::ipc::Channel<StreamEvent>,
) -> Result<(), String> {
    let _operation = update_safety::UPDATE_GATE.operation()?;
    let input = command_stdin::decode(stdin, stdin_encoding)?;
    let mut cmd = platform::build_command(&command, cwd.as_deref(), env.as_ref());
    if input.is_some() {
        cmd.stdin(std::process::Stdio::piped());
    }
    let owned = match state.launch(admission, &command_id, cmd).await? {
        stream_lifecycle::Launch::Started(owned) => owned,
        stream_lifecycle::Launch::Canceled => {
            let _ = on_event.send(StreamEvent::Exit { exit_code: 130 });
            return Ok(());
        }
    };
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30000));
    stream_lifecycle::run(owned, input, timeout, &on_event).await;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedCommandMessage {
    command_id: String,
    command: String,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    stdin: Option<String>,
    stdin_encoding: Option<String>,
    timeout: Option<u64>,
}

const AUTHORIZED_STREAM_COMMAND: &str = "execute_authorized_stream_command";

/// One `execute_authorized_stream_command` IPC, parsed while it is dispatched.
struct AuthorizedStreamRequest<R: tauri::Runtime> {
    state: StreamCommandState,
    // The page that sent this IPC. A Tauri-generated async command would only
    // read state at its spawned task's first poll, which can follow a page
    // replacement and so capture the replacement page instead.
    admission: stream_lifecycle::Admission,
    window: tauri::WebviewWindow<R>,
    authorization_id: String,
    message: serde_json::Value,
    on_event: tauri::ipc::Channel<StreamEvent>,
    // Separate from the signed message and output events; older frontends omit it.
    on_authorization_diagnostic: Option<serde_json::Value>,
    // The closed IO cause, on its own channel so the v1 receipt shape is frozen.
    on_authorization_cause_diagnostic: Option<serde_json::Value>,
    // An answered POST's rejection, independent of both send channels.
    on_authorization_response_diagnostic: Option<serde_json::Value>,
    // The same response's mitigation marker, on its own channel so the v1
    // response receipt shape is frozen.
    on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
    // Only an exact Vercel challenge of that response, on its own channel:
    // independent of the response and mitigation channels and their shapes.
    on_authorization_challenge_diagnostic: Option<serde_json::Value>,
    // The send error's unfolded IO kind and typed TLS presence, on its own
    // channel so the cause receipt's buckets are frozen.
    on_authorization_transport_diagnostic: Option<serde_json::Value>,
    // An unmapped first IO error's remaining kind and OS code family, on its
    // own channel so the transport detail's shape and buckets are frozen.
    on_authorization_io_diagnostic: Option<serde_json::Value>,
    // The send failure's connector phase, on its own channel so every send
    // receipt's shape is frozen. Without it the client keeps no connector layer.
    on_authorization_connector_diagnostic: Option<serde_json::Value>,
    // Independent optional channel for typed JSON response-read failures.
    on_authorization_response_read_diagnostic: Option<serde_json::Value>,
    // A read timeout's send-to-headers and read durations, on its own channel
    // so the read snapshot's shape is frozen. Used only beside the response
    // and read channels.
    on_authorization_response_read_timing_diagnostic: Option<serde_json::Value>,
    // Only literal `true`, beside the connector and read timing channels, adds
    // the connector snapshot at the response headers to that read timing.
    include_response_read_timing_connector: Option<serde_json::Value>,
    // Only literal `true`, beside the connector channel and only on Windows,
    // makes that channel's send failure snapshot v2 with the single call's
    // TCP progress when trustworthy. Anything else keeps the exact v1.
    include_connector_tcp_progress: Option<serde_json::Value>,
    // Only literal `true`, beside the TCP progress opt-in and only on
    // Windows, makes that snapshot v5 with the single call's first TCP
    // attempt and stream offsets when trustworthy. Anything else keeps v2.
    include_connector_tcp_timing: Option<serde_json::Value>,
    // Only literal `true`, beside the connector channel and only on Windows,
    // makes that channel's snapshot of a send timeout with no connector call
    // v3 when that send was seen checking out a pooled connection. Anything
    // else keeps the exact v1 or v2.
    include_connector_pool_checkout: Option<serde_json::Value>,
    // Only literal `true`, beside the pool checkout opt-in and only on
    // Windows, sends that v3 snapshot after the same send's shared client
    // lease settles, as v4 with what it found under the slot's lock.
    // Anything else keeps the exact v1 to v3.
    include_connector_client_retirement: Option<serde_json::Value>,
    // Only literal `true` opts in to the fence origin beside the exact fence
    // rejection; anything else keeps every rejection an exact string.
    include_stream_fence_origin: Option<serde_json::Value>,
    // Only literal `true`, beside the origin opt-in, adds a stop request's
    // unconfirmed cleanup leg as a sibling of that origin.
    include_stream_fence_cleanup: Option<serde_json::Value>,
    // Only literal `true`, beside both opt-ins above, adds the Windows taskkill
    // failure recorded with a stop request's or an owner timeout's
    // `tree_unconfirmed` leg.
    include_stream_fence_windows_taskkill: Option<serde_json::Value>,
    // Only literal `true`, beside all three opt-ins above, upgrades that
    // taskkill failure to its v2 receipt with the closed root report.
    include_stream_fence_windows_taskkill_root_report: Option<serde_json::Value>,
    // Only literal `true`, beside the origin opt-in and independent of the
    // others, adds a cancellation wait timeout's matched owner phase.
    include_stream_fence_cancel_wait_owner_phase: Option<serde_json::Value>,
    // Only literal `true`, beside the four taskkill root report opt-ins, adds
    // the first stop request source beside a report of taskkill's not-found
    // exit code, `requested_pid_not_found` or `unclassified`.
    include_stream_fence_stop_request_source: Option<serde_json::Value>,
    // Only literal `true`, beside the origin and cleanup opt-ins, adds on
    // macOS a stop request's first source and its tree-only leg's final
    // group probe class.
    include_stream_fence_darwin_stop: Option<serde_json::Value>,
    // Only literal true beside the origin and cleanup opt-ins.
    include_stream_fence_windows_leader_wait: Option<serde_json::Value>,
    // Only literal `true`, beside the origin opt-in and independent of the
    // others, adds which path recorded an `owner_process_error` origin.
    include_stream_fence_process_error_source: Option<serde_json::Value>,
    // Only literal `true`, beside the origin and process error source
    // opt-ins, adds why an `unproven_launch` source was unconfirmed.
    include_stream_fence_unproven_launch: Option<serde_json::Value>,
    // Only literal `true`, beside all three unproven launch opt-ins above,
    // upgrades an `unexpected_resume` path to its v2 receipt with the closed
    // resume count class, when recorded.
    include_stream_fence_resume_count: Option<serde_json::Value>,
}

impl<R: tauri::Runtime> AuthorizedStreamRequest<R> {
    /// Extract arguments with Tauri's own `CommandArg` implementations, in the
    /// order the generated handler used, so argument errors and optional
    /// diagnostic-channel handling are unchanged.
    fn from_invoke(
        message: &tauri::ipc::InvokeMessage<R>,
        acl: &Option<Vec<tauri::utils::acl::resolved::ResolvedCommand>>,
    ) -> Result<Self, tauri::ipc::InvokeError> {
        use tauri::ipc::{CommandArg, CommandItem};
        let item = |key: &'static str| CommandItem {
            plugin: None,
            name: AUTHORIZED_STREAM_COMMAND,
            key,
            message,
            acl,
        };
        let state = tauri::State::<StreamCommandState>::from_command(item("state"))?
            .inner()
            .clone();
        let admission = state.admit();
        Ok(Self {
            state,
            admission,
            window: CommandArg::from_command(item("window"))?,
            authorization_id: CommandArg::from_command(item("authorizationId"))?,
            message: CommandArg::from_command(item("message"))?,
            on_event: CommandArg::from_command(item("onEvent"))?,
            on_authorization_diagnostic: CommandArg::from_command(item(
                "onAuthorizationDiagnostic",
            ))?,
            on_authorization_cause_diagnostic: CommandArg::from_command(item(
                "onAuthorizationCauseDiagnostic",
            ))?,
            on_authorization_response_diagnostic: CommandArg::from_command(item(
                "onAuthorizationResponseDiagnostic",
            ))?,
            on_authorization_mitigation_diagnostic: CommandArg::from_command(item(
                "onAuthorizationMitigationDiagnostic",
            ))?,
            on_authorization_challenge_diagnostic: CommandArg::from_command(item(
                "onAuthorizationChallengeDiagnostic",
            ))?,
            on_authorization_transport_diagnostic: CommandArg::from_command(item(
                "onAuthorizationTransportDiagnostic",
            ))?,
            on_authorization_io_diagnostic: CommandArg::from_command(item(
                "onAuthorizationIoDiagnostic",
            ))?,
            on_authorization_connector_diagnostic: CommandArg::from_command(item(
                "onAuthorizationConnectorDiagnostic",
            ))?,
            on_authorization_response_read_diagnostic: CommandArg::from_command(item(
                "onAuthorizationResponseReadDiagnostic",
            ))?,
            on_authorization_response_read_timing_diagnostic: CommandArg::from_command(item(
                "onAuthorizationResponseReadTimingDiagnostic",
            ))?,
            include_response_read_timing_connector: CommandArg::from_command(item(
                "includeResponseReadTimingConnector",
            ))?,
            include_connector_tcp_progress: CommandArg::from_command(item(
                "includeConnectorTcpProgress",
            ))?,
            include_connector_tcp_timing: CommandArg::from_command(item(
                "includeConnectorTcpTiming",
            ))?,
            include_connector_pool_checkout: CommandArg::from_command(item(
                "includeConnectorPoolCheckout",
            ))?,
            include_connector_client_retirement: CommandArg::from_command(item(
                "includeConnectorClientRetirement",
            ))?,
            include_stream_fence_origin: CommandArg::from_command(item(
                "includeStreamFenceOrigin",
            ))?,
            include_stream_fence_cleanup: CommandArg::from_command(item(
                "includeStreamFenceCleanup",
            ))?,
            include_stream_fence_windows_taskkill: CommandArg::from_command(item(
                "includeStreamFenceWindowsTaskkill",
            ))?,
            include_stream_fence_windows_taskkill_root_report: CommandArg::from_command(item(
                "includeStreamFenceWindowsTaskkillRootReport",
            ))?,
            include_stream_fence_cancel_wait_owner_phase: CommandArg::from_command(item(
                "includeStreamFenceCancelWaitOwnerPhase",
            ))?,
            include_stream_fence_stop_request_source: CommandArg::from_command(item(
                "includeStreamFenceStopRequestSource",
            ))?,
            include_stream_fence_darwin_stop: CommandArg::from_command(item(
                "includeStreamFenceDarwinStop",
            ))?,
            include_stream_fence_windows_leader_wait: CommandArg::from_command(item(
                "includeStreamFenceWindowsLeaderWait",
            ))?,
            include_stream_fence_process_error_source: CommandArg::from_command(item(
                "includeStreamFenceProcessErrorSource",
            ))?,
            include_stream_fence_unproven_launch: CommandArg::from_command(item(
                "includeStreamFenceUnprovenLaunch",
            ))?,
            include_stream_fence_resume_count: CommandArg::from_command(item(
                "includeStreamFenceResumeCount",
            ))?,
        })
    }
}

/// Route `execute_authorized_stream_command` and `execute_authorized_pty_create`
/// to their synchronous dispatchers so page-generation admission is captured on
/// the IPC thread before any async await or blocking spawn runs. Every other
/// command goes to the generated handler. Tauri has already applied the ACL in
/// `Webview::on_message` before any invoke handler runs.
fn with_authorized_stream_dispatch<R: tauri::Runtime>(
    generated: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.command() == AUTHORIZED_STREAM_COMMAND {
            dispatch_authorized_stream_command(invoke)
        } else if invoke.message.command() == AUTHORIZED_PTY_CREATE_COMMAND {
            dispatch_authorized_pty_create(invoke)
        } else {
            generated(invoke)
        }
    }
}

/// Runs synchronously while the IPC is dispatched, so the admission is the
/// sending page's even if the spawned work first runs after a replacement.
fn dispatch_authorized_stream_command<R: tauri::Runtime>(invoke: tauri::ipc::Invoke<R>) -> bool {
    let tauri::ipc::Invoke {
        message,
        resolver,
        acl,
    } = invoke;
    match AuthorizedStreamRequest::from_invoke(&message, &acl) {
        Ok(request) => respond_authorized_stream_command(resolver, request),
        Err(error) => resolver.invoke_error(error),
    }
    true
}

/// The same response conversion the generated async wrapper performs.
fn respond_authorized_stream_command<R: tauri::Runtime>(
    resolver: tauri::ipc::InvokeResolver<R>,
    request: AuthorizedStreamRequest<R>,
) {
    resolver.respond_async_serialized(async move {
        use tauri::ipc::{InvokeError, IpcResponse};
        execute_authorized_stream_command(request)
            .await?
            .body()
            .map_err(InvokeError::from)
    });
}

/// The exact original rejection, as a string. Only an opted-in invocation's
/// exact fence rejection, with a recorded origin, is instead that same public
/// message beside the fence's closed v1 origin. With both opt-ins, a stop
/// request's or an owner timeout's recorded unconfirmed leg is added as that
/// origin's sibling. With all three, the Windows taskkill failure recorded
/// with either origin's `tree_unconfirmed` leg is added as a further sibling,
/// as its exact v1 receipt. With all four, that sibling is instead its v2
/// receipt when it has one. With all five, a stop request's v2 receipt of
/// taskkill's not-found exit code, `requested_pid_not_found` or
/// `unclassified`, is joined by the same stop request's first source; a
/// timeout never records one.
/// Separately, with the origin, cleanup and Darwin stop opt-ins, on macOS a
/// stop request's `tree_unconfirmed` leg from the Unix tree stop is joined by
/// its first source and final group probe class, as one closed v1 receipt.
/// Separately, with the origin and owner phase opt-ins, a
/// `cancel_wait_timeout` origin's recorded owner phase is added as that
/// origin's sibling. Separately, with the origin and process error source
/// opt-ins, an `owner_process_error` origin's recorded path is added as that
/// origin's sibling. With the unproven launch opt-in as well, an
/// `unproven_launch` source's recorded path is joined by why it was
/// unconfirmed. With the resume count opt-in too, an `unexpected_resume`
/// path whose closed resume count class was recorded is its v2 receipt.
#[allow(clippy::too_many_arguments)]
fn authorized_stream_rejection(
    state: &StreamCommandState,
    error: String,
    include_stream_fence_origin: bool,
    include_stream_fence_cleanup: bool,
    include_stream_fence_windows_taskkill: bool,
    include_stream_fence_windows_taskkill_root_report: bool,
    include_stream_fence_cancel_wait_owner_phase: bool,
    include_stream_fence_stop_request_source: bool,
    include_stream_fence_darwin_stop: bool,
    include_stream_fence_windows_leader_wait: bool,
    include_stream_fence_process_error_source: bool,
    include_stream_fence_unproven_launch: bool,
    include_stream_fence_resume_count: bool,
) -> tauri::ipc::InvokeError {
    let fence_rejection =
        include_stream_fence_origin && error == stream_lifecycle::STOP_UNCONFIRMED;
    let receipts = if fence_rejection {
        state.fence_receipts()
    } else {
        None
    };
    let Some(receipts) = receipts else {
        return tauri::ipc::InvokeError::from(error);
    };
    let mut rejection = serde_json::json!({
        "message": error,
        "streamFence": receipts.origin,
    });
    if let Some(cleanup) = receipts.cleanup.filter(|_| include_stream_fence_cleanup) {
        rejection["streamFenceCleanup"] = serde_json::json!(cleanup);
        if let Some(leader_wait) = receipts
            .windows_leader_wait
            .filter(|_| include_stream_fence_windows_leader_wait)
        {
            rejection["streamFenceWindowsLeaderWait"] = serde_json::json!(leader_wait);
        }
        // The fence records a taskkill failure only with its own stop
        // request's or timeout's `tree_unconfirmed` leg.
        if let Some(taskkill) = receipts
            .windows_taskkill
            .filter(|_| include_stream_fence_windows_taskkill)
        {
            // Only a nonzero exit with a code has a v2 receipt; every other
            // failure, and every request without the fourth opt-in, keeps v1.
            let root_report = receipts
                .windows_taskkill_root_report
                .filter(|_| include_stream_fence_windows_taskkill_root_report);
            rejection["streamFenceWindowsTaskkill"] =
                serde_json::json!(root_report.unwrap_or(taskkill));
            // The fence exposes a source only with its own stop request's
            // report of the not-found exit code, which rides only that v2
            // receipt.
            if let Some(source) = receipts
                .stop_request_source
                .filter(|_| root_report.is_some() && include_stream_fence_stop_request_source)
            {
                rejection["streamFenceStopRequestSource"] = serde_json::json!(source);
            }
        }
        // Recorded only on macOS, beside its own stop request's
        // `tree_unconfirmed` leg and never beside a taskkill failure.
        if let Some(darwin_stop) = receipts
            .darwin_stop
            .filter(|_| include_stream_fence_darwin_stop)
        {
            rejection["streamFenceDarwinStop"] = serde_json::json!(darwin_stop);
        }
    }
    // The fence records an owner phase only with its own cancellation wait
    // timeout origin, never beside a cleanup leg.
    if let Some(phase) = receipts
        .cancel_wait_owner_phase
        .filter(|_| include_stream_fence_cancel_wait_owner_phase)
    {
        rejection["streamFenceCancelWaitOwnerPhase"] = serde_json::json!(phase);
    }
    // Recorded only with its own `owner_process_error` origin, never beside
    // a cleanup leg or owner phase.
    if let Some(source) = receipts
        .process_error_source
        .filter(|_| include_stream_fence_process_error_source)
    {
        rejection["streamFenceProcessErrorSource"] = serde_json::json!(source);
        // Recorded only with its own `unproven_launch` source.
        if let Some(unproven) = receipts
            .unproven_launch
            .filter(|_| include_stream_fence_unproven_launch)
        {
            // Only an `unexpected_resume` path with a recorded resume count
            // has a v2 receipt; every other path, and every request without
            // the resume count opt-in, keeps v1.
            rejection["streamFenceUnprovenLaunch"] = match receipts
                .unproven_launch_resume_count
                .filter(|_| include_stream_fence_resume_count)
            {
                Some(resume_count) => serde_json::json!(resume_count),
                None => serde_json::json!(unproven),
            };
        }
    }
    tauri::ipc::InvokeError(rejection)
}

async fn execute_authorized_stream_command<R: tauri::Runtime>(
    request: AuthorizedStreamRequest<R>,
) -> Result<(), tauri::ipc::InvokeError> {
    use authorization_connector_diagnostics::ConnectorPhaseSnapshot;
    use authorization_response_diagnostics::{
        ChallengeCandidate, ResponseMitigationReceipt, ResponseReadSnapshot, ResponseReadTiming,
        ResponseRejectionReceipt,
    };
    use authorization_send_diagnostics::{
        SendFailureCause, SendFailureReceipt, SendIoSupplement, SendTransportDetail,
    };
    let AuthorizedStreamRequest {
        state,
        admission,
        window,
        authorization_id,
        message,
        on_event,
        on_authorization_diagnostic,
        on_authorization_cause_diagnostic,
        on_authorization_response_diagnostic,
        on_authorization_mitigation_diagnostic,
        on_authorization_challenge_diagnostic,
        on_authorization_transport_diagnostic,
        on_authorization_io_diagnostic,
        on_authorization_connector_diagnostic,
        on_authorization_response_read_diagnostic,
        on_authorization_response_read_timing_diagnostic,
        include_response_read_timing_connector,
        include_connector_tcp_progress,
        include_connector_tcp_timing,
        include_connector_pool_checkout,
        include_connector_client_retirement,
        include_stream_fence_origin,
        include_stream_fence_cleanup,
        include_stream_fence_windows_taskkill,
        include_stream_fence_windows_taskkill_root_report,
        include_stream_fence_cancel_wait_owner_phase,
        include_stream_fence_stop_request_source,
        include_stream_fence_darwin_stop,
        include_stream_fence_windows_leader_wait,
        include_stream_fence_process_error_source,
        include_stream_fence_unproven_launch,
        include_stream_fence_resume_count,
    } = request;
    let webview = || AsRef::<tauri::Webview<R>>::as_ref(&window).clone();
    let response_channel =
        authorization_diagnostic_channel_id(on_authorization_response_diagnostic)
            .map(|id| id.channel_on::<R, ResponseRejectionReceipt>(webview()));
    let mitigation_channel =
        authorization_diagnostic_channel_id(on_authorization_mitigation_diagnostic)
            .map(|id| id.channel_on::<R, ResponseMitigationReceipt>(webview()));
    // The read timing joins the response receipt itself, never a
    // mitigation marker alone.
    let has_response_channel = response_channel.is_some();
    let challenge_channel =
        authorization_diagnostic_channel_id(on_authorization_challenge_diagnostic)
            .map(|id| id.channel_on::<R, ChallengeCandidate>(webview()));
    // Any one channel alone is enough; each send fails on its own. The
    // challenge candidate is moved out first, never serialized with the
    // receipt, and dropped unsent without its own channel.
    let response_rejection_observer = (response_channel.is_some()
        || mitigation_channel.is_some()
        || challenge_channel.is_some())
    .then(|| {
        move |mut receipt: ResponseRejectionReceipt, mitigation: ResponseMitigationReceipt| {
            let challenge = receipt.take_challenge();
            if let Some(channel) = &response_channel {
                let _ = channel.send(receipt);
            }
            if let Some(channel) = &mitigation_channel {
                let _ = channel.send(mitigation);
            }
            if let (Some(channel), Some(challenge)) = (&challenge_channel, challenge) {
                let _ = channel.send(challenge);
            }
        }
    });
    let receipt_channel = authorization_diagnostic_channel_id(on_authorization_diagnostic)
        .map(|id| id.channel_on::<R, SendFailureReceipt>(webview()));
    let cause_channel = authorization_diagnostic_channel_id(on_authorization_cause_diagnostic)
        .map(|id| id.channel_on::<R, SendFailureCause>(webview()));
    let transport_channel =
        authorization_diagnostic_channel_id(on_authorization_transport_diagnostic)
            .map(|id| id.channel_on::<R, SendTransportDetail>(webview()));
    let io_channel = authorization_diagnostic_channel_id(on_authorization_io_diagnostic)
        .map(|id| id.channel_on::<R, SendIoSupplement>(webview()));
    let any_send_channel = receipt_channel.is_some()
        || cause_channel.is_some()
        || transport_channel.is_some()
        || io_channel.is_some();
    let send_failure_observer = any_send_channel.then(|| {
        move |receipt: SendFailureReceipt, cause: SendFailureCause, detail: SendTransportDetail| {
            if let Some(channel) = &receipt_channel {
                let _ = channel.send(receipt);
            }
            if let Some(channel) = &cause_channel {
                let _ = channel.send(cause);
            }
            if let (Some(channel), Some(supplement)) = (&io_channel, detail.io_supplement()) {
                let _ = channel.send(supplement);
            }
            if let Some(channel) = &transport_channel {
                let _ = channel.send(detail);
            }
        }
    });
    let connector_phase_observer =
        authorization_diagnostic_channel_id(on_authorization_connector_diagnostic)
            .map(|id| id.channel_on::<R, ConnectorPhaseSnapshot>(webview()))
            .map(|channel| {
                move |snapshot: ConnectorPhaseSnapshot| {
                    let _ = channel.send(snapshot);
                }
            });
    let response_read_channel =
        authorization_diagnostic_channel_id(on_authorization_response_read_diagnostic)
            .map(|id| id.channel_on::<R, ResponseReadSnapshot>(webview()));
    let has_response_read_channel = response_read_channel.is_some();
    let response_read_observer = response_read_channel.map(|channel| {
        move |snapshot: ResponseReadSnapshot| {
            let _ = channel.send(snapshot);
        }
    });
    // Resolved only beside actual response and read channels.
    let response_read_timing_observer = (has_response_channel && has_response_read_channel)
        .then(|| {
            authorization_diagnostic_channel_id(on_authorization_response_read_timing_diagnostic)
        })
        .flatten()
        .map(|id| id.channel_on::<R, ResponseReadTiming>(webview()))
        .map(|channel| {
            move |timing: ResponseReadTiming| {
                let _ = channel.send(timing);
            }
        });
    let message = redeem_authorized_message_observed(
        &authorization_id,
        message,
        &window,
        authorization_client::Operation::StreamCommand,
        send_failure_observer,
        response_rejection_observer,
        connector_phase_observer,
        response_read_observer,
        response_read_timing_observer,
        // Malformed or absent values keep the v1 timing shape.
        include_response_read_timing_connector == Some(serde_json::Value::Bool(true)),
        // Likewise the v1 connector snapshot; ignored off Windows.
        cfg!(windows) && include_connector_tcp_progress == Some(serde_json::Value::Bool(true)),
        // Likewise the v2 snapshot; v5 only beside the progress opt-in.
        cfg!(windows) && include_connector_tcp_timing == Some(serde_json::Value::Bool(true)),
        // Likewise; v3 only for a send timeout seen checking out a pooled
        // connection.
        cfg!(windows) && include_connector_pool_checkout == Some(serde_json::Value::Bool(true)),
        // Likewise; v4 only for that v3 snapshot, once its lease settled.
        cfg!(windows) && include_connector_client_retirement == Some(serde_json::Value::Bool(true)),
    )
    .await?;
    authorized_operation_type(&message, &["command"])?;
    let command: AuthorizedCommandMessage =
        serde_json::from_value(message).map_err(|_| "Invalid authorized command".to_string())?;
    // Read only after authorization, and only literal `true` opts in.
    let include_stream_fence_origin =
        include_stream_fence_origin == Some(serde_json::Value::Bool(true));
    let include_stream_fence_cleanup =
        include_stream_fence_cleanup == Some(serde_json::Value::Bool(true));
    let include_stream_fence_windows_taskkill =
        include_stream_fence_windows_taskkill == Some(serde_json::Value::Bool(true));
    let include_stream_fence_windows_taskkill_root_report =
        include_stream_fence_windows_taskkill_root_report == Some(serde_json::Value::Bool(true));
    let include_stream_fence_cancel_wait_owner_phase =
        include_stream_fence_cancel_wait_owner_phase == Some(serde_json::Value::Bool(true));
    let include_stream_fence_stop_request_source =
        include_stream_fence_stop_request_source == Some(serde_json::Value::Bool(true));
    let include_stream_fence_darwin_stop =
        include_stream_fence_darwin_stop == Some(serde_json::Value::Bool(true));
    let include_stream_fence_windows_leader_wait =
        include_stream_fence_windows_leader_wait == Some(serde_json::Value::Bool(true));
    let include_stream_fence_process_error_source =
        include_stream_fence_process_error_source == Some(serde_json::Value::Bool(true));
    let include_stream_fence_unproven_launch =
        include_stream_fence_unproven_launch == Some(serde_json::Value::Bool(true));
    let include_stream_fence_resume_count =
        include_stream_fence_resume_count == Some(serde_json::Value::Bool(true));
    let keep_awake = window.try_state::<keep_awake::KeepAwake>();
    let _awake = keep_awake.as_deref().map(keep_awake::KeepAwake::activity);
    execute_stream_command(
        &state,
        admission,
        command.command_id,
        command.command,
        command.cwd,
        command.env,
        command.stdin,
        command.stdin_encoding,
        command.timeout,
        on_event,
    )
    .await
    .map_err(|error| {
        authorized_stream_rejection(
            &state,
            error,
            include_stream_fence_origin,
            include_stream_fence_cleanup,
            include_stream_fence_windows_taskkill,
            include_stream_fence_windows_taskkill_root_report,
            include_stream_fence_cancel_wait_owner_phase,
            include_stream_fence_stop_request_source,
            include_stream_fence_darwin_stop,
            include_stream_fence_windows_leader_wait,
            include_stream_fence_process_error_source,
            include_stream_fence_unproven_launch,
            include_stream_fence_resume_count,
        )
    })
}

#[tauri::command]
async fn cancel_stream_command(
    state: tauri::State<'_, StreamCommandState>,
    command_id: String,
) -> Result<bool, String> {
    // The owner signals its own unreaped tree; never a PID that may be stale.
    Ok(state.cancel(&command_id).await)
}

/// The admitting document is gone: stop the streamed commands and PTY sessions it owns.
fn invalidate_page_generation<R: tauri::Runtime>(app: &tauri::AppHandle<R>, cause: &str) {
    let stopped_ptys = app
        .try_state::<PtyState>()
        .map_or(0, |pty_state| pty_state.request_stop_all());
    if let Some(streams) = app.try_state::<StreamCommandState>() {
        let (generation, stopping) = streams.invalidate();
        log::info!(
            "Desktop page generation {generation} after {cause}; stopping {} streamed command(s) and {stopped_ptys} PTY session(s) from the previous page",
            stopping.len()
        );
    } else if stopped_ptys > 0 {
        log::info!("Desktop stopping {stopped_ptys} PTY session(s) after {cause}");
    }
}

/// Normal exit: stop streamed command trees and PTYs, then mark the exit clean.
/// Abrupt native death (SIGKILL, abort, power loss) cannot run this.
fn stop_native_work_on_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    // Signal stream owners first so their cleanup overlaps the PTY wait.
    let streams = app
        .try_state::<StreamCommandState>()
        .map(|streams| streams.invalidate_for_exit().1);
    if let Some(pty_state) = app.try_state::<PtyState>() {
        pty_state.stop_all();
    }
    if let Some(cleanups) = streams {
        if !stream_lifecycle::resolved_blocking(&cleanups, EXIT_STREAM_CLEANUP_WAIT) {
            log::warn!("Desktop could not confirm streamed commands stopped before exit");
        }
    }
    if let Some(keep_awake) = app.try_state::<keep_awake::KeepAwake>() {
        keep_awake.shutdown();
    }
    if let Some(diagnostics) = app.try_state::<lifecycle_diagnostics::LifecycleDiagnostics>() {
        diagnostics.record_clean_exit();
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
const MAX_WEB_PROCESS_RELOADS_IN_WINDOW: usize = 3;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
const WEB_PROCESS_CRASH_WINDOW: Duration = Duration::from_secs(30);

/// Last trusted main-frame URL committed in the main WebView so web-process
/// crash recovery can navigate back instead of no-op reloading `about:blank`.
#[cfg(any(target_os = "macos", target_os = "linux"))]
struct LastTrustedMainUrl(std::sync::Mutex<Option<url::Url>>);

/// Excludes transient auth/logout routes (which may carry one-time tokens or
/// callback states in query strings) from being retained or replayed on crash recovery.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_recoverable_trusted_main_url(url: &url::Url) -> bool {
    if !validate_origin(url.as_str()) {
        return false;
    }
    let path = url.path();
    const NON_RECOVERABLE_PREFIXES: [&str; 5] = [
        "/desktop-callback",
        "/desktop-login",
        "/callback",
        "/logout",
        "/api/auth",
    ];
    !NON_RECOVERABLE_PREFIXES.iter().any(|prefix| {
        path == *prefix
            || path
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn fallback_url_for_blank_reload(
    current: Option<&url::Url>,
    last_trusted: Option<&url::Url>,
) -> Option<url::Url> {
    let is_blank = match current {
        None => true,
        Some(url) => url.scheme() == "about" || url.as_str().is_empty(),
    };
    if !is_blank {
        return None;
    }
    if let Some(trusted) = last_trusted {
        return Some(trusted.clone());
    }
    let default_url = if cfg!(debug_assertions) {
        "http://localhost:3000"
    } else {
        "https://hackerai.co"
    };
    url::Url::parse(default_url).ok()
}

#[cfg(any(target_os = "linux", test))]
fn should_reload_linux_web_process(reason: lifecycle_diagnostics::WebProcessTermination) -> bool {
    reason != lifecycle_diagnostics::WebProcessTermination::Api
}

/// Bounds automatic WebView reloads after repeated web-content process
/// terminations so a persistent crash cannot spin in an infinite reload loop.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
struct WebProcessCrashBreaker {
    max_reloads: usize,
    window: Duration,
    timestamps: std::collections::VecDeque<std::time::Instant>,
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
impl WebProcessCrashBreaker {
    fn new(max_reloads: usize, window: Duration) -> Self {
        Self {
            max_reloads,
            window,
            timestamps: std::collections::VecDeque::with_capacity(max_reloads),
        }
    }

    fn allow_reload(&mut self, now: std::time::Instant) -> bool {
        while let Some(&oldest) = self.timestamps.front() {
            if now.saturating_duration_since(oldest) >= self.window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.timestamps.len() >= self.max_reloads {
            return false;
        }
        self.timestamps.push_back(now);
        true
    }
}

/// WebKitGTK does not auto-reload after losing its web process: stop commands
/// owned by the gone document, then trigger a bounded reload/navigation so
/// Linux users recover instead of staying on a permanent blank window.
#[cfg(target_os = "linux")]
fn watch_linux_web_process(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("Main window unavailable; web process termination is not observed");
        return;
    };
    let handle = app.handle().clone();
    let crash_breaker = std::sync::Mutex::new(WebProcessCrashBreaker::new(
        MAX_WEB_PROCESS_RELOADS_IN_WINDOW,
        WEB_PROCESS_CRASH_WINDOW,
    ));
    let observed = window.with_webview(move |webview| {
        use webkit2gtk::WebViewExt;
        webview
            .inner()
            .connect_web_process_terminated(move |web_view, reason| {
                let reason = lifecycle_diagnostics::WebProcessTermination::from(reason);
                log::warn!("Desktop web process terminated: {reason:?}");
                if let Some(diagnostics) =
                    handle.try_state::<lifecycle_diagnostics::LifecycleDiagnostics>()
                {
                    diagnostics.record_web_process_termination(reason);
                }
                invalidate_page_generation(&handle, "web process termination");
                if !should_reload_linux_web_process(reason) {
                    return;
                }
                let allow_reload = crash_breaker
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .allow_reload(std::time::Instant::now());
                if allow_reload {
                    let current_url = web_view
                        .uri()
                        .and_then(|uri| url::Url::parse(uri.as_str()).ok());
                    let last_trusted = handle
                        .try_state::<LastTrustedMainUrl>()
                        .and_then(|state| state.0.lock().unwrap_or_else(|e| e.into_inner()).clone());
                    if let Some(fallback) =
                        fallback_url_for_blank_reload(current_url.as_ref(), last_trusted.as_ref())
                    {
                        web_view.load_uri(fallback.as_str());
                    } else {
                        web_view.reload();
                    }
                } else {
                    log::error!(
                        "Linux web process terminated repeatedly (>{MAX_WEB_PROCESS_RELOADS_IN_WINDOW} times within {}s); skipping automatic reload",
                        WEB_PROCESS_CRASH_WINDOW.as_secs()
                    );
                }
            });
    });
    if observed.is_err() {
        log::warn!("Web process termination is not observed");
    }
}

/// Start a local HTTP server for dev mode auth callbacks.
/// This replaces deep links which don't work in `tauri dev` on macOS.
/// Only compiled in debug builds — matches the cfg-gated call site at the
/// bottom of `run()`. Without this gate, release builds error out with
/// `dead_code` under `actions-rust-lang/setup-rust-toolchain@v1`'s
/// `RUSTFLAGS=-D warnings`.
#[cfg(debug_assertions)]
async fn start_dev_auth_server(app_handle: tauri::AppHandle) {
    let listener = match tokio::net::TcpListener::bind("127.0.0.1:0").await {
        Ok(l) => l,
        Err(e) => {
            log::error!("Failed to start dev auth server: {}", e);
            return;
        }
    };

    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(e) => {
            log::error!("Failed to get dev auth server address: {}", e);
            return;
        }
    };
    DEV_AUTH_PORT.store(port, Ordering::Relaxed);
    log::info!(
        "Dev auth callback server listening on http://localhost:{}",
        port
    );

    loop {
        let (mut stream, _) = match listener.accept().await {
            Ok(conn) => conn,
            Err(e) => {
                log::warn!("Dev auth server accept error: {}", e);
                continue;
            }
        };

        let handle = app_handle.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            let n = match stream.read(&mut buf).await {
                Ok(n) => n,
                Err(_) => return,
            };

            let request = String::from_utf8_lossy(&buf[..n]);

            // Parse the request line: GET /auth-callback?token=...&origin=... HTTP/1.1
            let path = match request.lines().next() {
                Some(line) => {
                    let parts: Vec<&str> = line.split_whitespace().collect();
                    if parts.len() >= 2 && parts[0] == "GET" {
                        parts[1].to_string()
                    } else {
                        String::new()
                    }
                }
                None => String::new(),
            };

            if !path.starts_with("/auth-callback") {
                let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n";
                let _ = stream.write_all(response.as_bytes()).await;
                return;
            }

            // Parse query params from the path
            let fake_url = format!("http://localhost{}", path);
            let parsed = match url::Url::parse(&fake_url) {
                Ok(u) => u,
                Err(_) => {
                    let response = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
                    let _ = stream.write_all(response.as_bytes()).await;
                    return;
                }
            };

            let token = parsed
                .query_pairs()
                .find(|(k, _)| k == "token")
                .map(|(_, v)| v.to_string());
            let origin = parsed
                .query_pairs()
                .find(|(k, _)| k == "origin")
                .map(|(_, v)| v.to_string());
            let desktop_state = parsed
                .query_pairs()
                .find(|(k, _)| k == "desktop_state")
                .map(|(_, v)| v.to_string());

            match (token, desktop_state) {
                (Some(ref t), Some(ref state))
                    if is_valid_token_format(t)
                        && consume_pending_desktop_auth_state(&handle, state) =>
                {
                    let origin = origin
                        .filter(|o| validate_origin(o))
                        .unwrap_or_else(|| "http://localhost:3000".to_string());

                    let encoded_token: String =
                        url::form_urlencoded::byte_serialize(t.as_bytes()).collect();
                    let encoded_state: String =
                        url::form_urlencoded::byte_serialize(state.as_bytes()).collect();
                    let callback_url = format!(
                        "{}/desktop-callback?token={}&desktop_state={}",
                        origin, encoded_token, encoded_state
                    );

                    log::info!("Dev auth: navigating to callback");

                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                        if let Ok(parsed_url) = callback_url.parse() {
                            let _ = window.navigate(parsed_url);
                        }
                    }

                    // Return a page that tells the user to close the tab
                    let body = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><title>Auth Complete</title><style>body{font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0a0a0a;color:#fff}h1{font-size:1.5rem}</style></head><body><h1>Authentication complete. You can close this tab.</h1><script>window.close()</script></body></html>"#;
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nCache-Control: no-store\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                }
                _ => {
                    log::warn!("Dev auth: invalid or missing token/auth state");
                    let response = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n";
                    let _ = stream.write_all(response.as_bytes()).await;
                }
            }
        });
    }
}

fn get_last_update_check_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("last_update_check"))
}

async fn should_check_for_updates(app: &tauri::AppHandle) -> bool {
    let Some(file_path) = get_last_update_check_file(app) else {
        return true;
    };

    tokio::task::spawn_blocking(move || match fs::read_to_string(&file_path) {
        Ok(content) => {
            let last_check: u64 = content.trim().parse().unwrap_or(0);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            now.saturating_sub(last_check) >= UPDATE_CHECK_INTERVAL.as_secs()
        }
        Err(_) => true,
    })
    .await
    .unwrap_or(true)
}

async fn save_update_check_timestamp(app: &tauri::AppHandle) {
    let Some(file_path) = get_last_update_check_file(app) else {
        return;
    };

    let _ = tokio::task::spawn_blocking(move || {
        if let Some(parent) = file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();

        if let Err(e) = fs::write(&file_path, now.to_string()) {
            log::warn!("Failed to save update check timestamp: {}", e);
        }
    })
    .await;
}

fn get_allowed_hosts() -> Vec<String> {
    match std::env::var("HACKERAI_ALLOWED_HOSTS") {
        Ok(hosts) => hosts.split(',').map(|s| s.trim().to_string()).collect(),
        // Matches the pages build.rs gives access to the native commands.
        Err(_) if cfg!(debug_assertions) => {
            vec!["hackerai.co".to_string(), "localhost".to_string()]
        }
        Err(_) => vec!["hackerai.co".to_string()],
    }
}

fn is_valid_token_format(token: &str) -> bool {
    token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit())
}

fn deep_link_log_label(url: &url::Url) -> String {
    let mut label = format!("{}:", url.scheme());
    if let Some(host) = url.host_str() {
        label.push_str("//");
        label.push_str(host);
    }
    label.push_str(url.path());
    label
}

fn validate_origin(origin: &str) -> bool {
    match url::Url::parse(origin) {
        Ok(parsed) => {
            let host = parsed.host_str().unwrap_or("");
            let scheme = parsed.scheme();
            let allowed_hosts = get_allowed_hosts();
            let is_allowed_host = allowed_hosts.iter().any(|allowed| host == allowed);
            let is_valid_scheme = scheme == "https" || (host == "localhost" && scheme == "http");
            is_allowed_host && is_valid_scheme
        }
        Err(_) => false,
    }
}

fn consume_pending_desktop_auth_state(app: &tauri::AppHandle, desktop_state: &str) -> bool {
    if !is_valid_token_format(desktop_state) {
        return false;
    }

    let Some(pending_states) = app.try_state::<PendingDesktopAuthStates>() else {
        log::error!("Desktop auth state store is unavailable");
        return false;
    };

    let now = SystemTime::now();
    let mut states = match pending_states.0.lock() {
        Ok(states) => states,
        Err(_) => {
            log::error!("Desktop auth state lock poisoned");
            return false;
        }
    };

    prune_expired_auth_states(&mut states, now);
    states
        .remove(desktop_state)
        .map(|expires_at| expires_at > now)
        .unwrap_or(false)
}

fn handle_auth_deep_link(app: &tauri::AppHandle, url: &url::Url) {
    if url.scheme() != "hackerai" {
        return;
    }

    if url.host_str() == Some("auth") || url.path() == "/auth" || url.path() == "auth" {
        match url
            .query_pairs()
            .find(|(k, _)| k == "token")
            .map(|(_, v)| v)
        {
            Some(token) => {
                if !is_valid_token_format(&token) {
                    log::error!("Invalid token format in deep link");
                    return;
                }

                let desktop_state = match url
                    .query_pairs()
                    .find(|(k, _)| k == "desktop_state")
                    .map(|(_, v)| v.to_string())
                {
                    Some(state) if consume_pending_desktop_auth_state(app, &state) => state,
                    _ => {
                        log::error!("Auth deep link missing valid desktop auth state");
                        return;
                    }
                };

                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                    // Get and validate origin from deep link query params
                    let origin = url
                        .query_pairs()
                        .find(|(k, _)| k == "origin")
                        .map(|(_, v)| v.to_string())
                        .filter(|o| validate_origin(o))
                        .unwrap_or_else(|| {
                            log::warn!("Deep link has missing or invalid origin, using production");
                            "https://hackerai.co".to_string()
                        });

                    let encoded_token: String =
                        url::form_urlencoded::byte_serialize(token.as_bytes()).collect();
                    let encoded_state: String =
                        url::form_urlencoded::byte_serialize(desktop_state.as_bytes()).collect();
                    let callback_url = format!(
                        "{}/desktop-callback?token={}&desktop_state={}",
                        origin, encoded_token, encoded_state
                    );
                    log::info!("Navigating to desktop callback");

                    match callback_url.parse() {
                        Ok(parsed_url) => {
                            if window.navigate(parsed_url).is_err() {
                                log::error!("Failed to navigate to callback URL");
                                // Try to navigate to error page
                                let error_url = format!("{}/login?error=navigation_failed", origin);
                                if let Ok(error_parsed) = error_url.parse() {
                                    let _ = window.navigate(error_parsed);
                                }
                            }
                        }
                        Err(_) => {
                            log::error!("Invalid callback URL format");
                        }
                    }
                }
            }
            None => {
                if url.query_pairs().any(|(k, _)| k == "error") {
                    log::error!("Auth deep link received with an error");
                } else {
                    log::warn!(
                        "Auth deep link received without token: {}",
                        deep_link_log_label(url)
                    );
                }
            }
        }
    }
}

async fn check_update(
    builder: tauri_plugin_updater::UpdaterBuilder,
    check_timeout: Duration,
    download_timeout: Duration,
) -> tauri_plugin_updater::Result<Option<tauri_plugin_updater::Update>> {
    // Ask HTTP caches to revalidate the manifest so each check sees the latest
    // release. The returned download copies builder headers; keep the
    // binary request unchanged.
    let updater = builder
        .header("cache-control", "no-cache")?
        .timeout(check_timeout)
        .build()?;
    let mut update = updater.check().await?;
    if let Some(update) = update.as_mut() {
        update.headers.remove("cache-control");
        // The updater does not propagate the check timeout to the returned download.
        // Bound HTTP activity without timing out user approval or native installation.
        update.timeout = Some(download_timeout);
    }
    Ok(update)
}

/// Shows a native message dialog without blocking a Tokio worker thread.
async fn show_message_dialog(
    dialog: tauri_plugin_dialog::MessageDialogBuilder<tauri::Wry>,
) -> bool {
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.show(move |accepted| {
        let _ = tx.send(accepted);
    });
    rx.await.unwrap_or(false)
}

/// Native prompts in the update sequence. Tests script the answers.
trait UpdatePrompts {
    /// "Update Available": true downloads the feed's latest release.
    async fn offer(&mut self, version: &str) -> bool;
    /// "Ready to install": final consent for the verified download of `version`.
    async fn approve(&mut self, version: &str) -> bool;
    /// "Update not started": the refusal never reached the installer.
    async fn retry(&mut self, message: &str) -> bool;
    async fn stop(&mut self, outcome: UpdateStop);
}

#[derive(Debug)]
enum UpdateStop {
    CheckFailed(String),
    NoLongerOffered,
    DownloadFailed,
    NotPrepared,
    InstallFailed(String),
}

#[derive(Clone)]
enum UpdateGateRef {
    Static(&'static update_safety::UpdateGate),
    #[cfg(test)]
    Shared(std::sync::Arc<update_safety::UpdateGate>),
}

impl std::ops::Deref for UpdateGateRef {
    type Target = update_safety::UpdateGate;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Static(gate) => gate,
            #[cfg(test)]
            Self::Shared(gate) => gate,
        }
    }
}

/// A release is the same only if the feed still offers these exact signed bytes.
fn same_release(a: &tauri_plugin_updater::Update, b: &tauri_plugin_updater::Update) -> bool {
    a.version == b.version && a.download_url == b.download_url && a.signature == b.signature
}

/// Owns the download/approve/install sequence. A newer release can be
/// published while any prompt is open, so every Download and Install now
/// rechecks the feed. Approval applies only to the release it named.
struct UpdateFlow<'a, B> {
    /// Fresh trusted builder per check, keeping configured target and endpoints.
    updater: B,
    check_timeout: Duration,
    download_timeout: Duration,
    gate: UpdateGateRef,
    directory: Option<&'a Path>,
    current_version: &'a str,
}

impl<B: Fn() -> tauri_plugin_updater::UpdaterBuilder> UpdateFlow<'_, B> {
    async fn check(&self) -> tauri_plugin_updater::Result<Option<tauri_plugin_updater::Update>> {
        check_update((self.updater)(), self.check_timeout, self.download_timeout).await
    }

    async fn run(
        &self,
        offered: &str,
        prompts: &mut impl UpdatePrompts,
        mut install: impl FnMut(&tauri_plugin_updater::Update, Vec<u8>) -> Result<(), String>
            + Send
            + 'static,
    ) {
        if !prompts.offer(offered).await {
            return;
        }
        // The approved release and its verified bytes, awaiting a recheck.
        let mut ready: Option<(tauri_plugin_updater::Update, Vec<u8>)> = None;
        loop {
            // Never fall back to a previously captured release.
            let latest = match self.check().await {
                Ok(Some(update)) => update,
                Ok(None) => return prompts.stop(UpdateStop::NoLongerOffered).await,
                Err(error) => {
                    log::warn!("Desktop update recheck failed: {error}");
                    return prompts
                        .stop(UpdateStop::CheckFailed(error.to_string()))
                        .await;
                }
            };
            if let Some((approved, bytes)) = ready.take() {
                if same_release(&approved, &latest) {
                    drop(latest);
                    let Some(directory) = self.directory else {
                        return prompts.stop(UpdateStop::NotPrepared).await;
                    };
                    let gate = self.gate.clone();
                    let dir_owned = directory.to_path_buf();
                    let from_owned = self.current_version.to_string();
                    let joined = tokio::task::spawn_blocking(move || {
                        let mut download = Some(bytes);
                        let result = update_safety::install_after_approval(
                            &gate,
                            &dir_owned,
                            &from_owned,
                            &approved.version,
                            true,
                            || {
                                let bytes = download
                                    .take()
                                    .expect("verified download available before installation");
                                install(&approved, bytes)
                            },
                        );
                        (result, approved, download, install)
                    })
                    .await;
                    let (result, approved, download, returned_install) = match joined {
                        Ok(tuple) => tuple,
                        Err(_) => return prompts.stop(UpdateStop::NotPrepared).await,
                    };
                    install = returned_install;
                    match (result, download) {
                        (Ok(()), _) => return,
                        // A busy gate or receipt failure never handed bytes to
                        // the installer. Keep them for a retry that rechecks.
                        (Err(message), Some(bytes)) => {
                            if !prompts.retry(&message).await {
                                return;
                            }
                            ready = Some((approved, bytes));
                            continue;
                        }
                        (Err(message), None) => {
                            return prompts.stop(UpdateStop::InstallFailed(message)).await;
                        }
                    }
                }
                log::info!(
                    "Desktop update changed from {} to {} before installation",
                    approved.version,
                    latest.version
                );
                // Release the stale download before fetching its replacement.
            }
            let bytes = match latest.download(|_, _| {}, || {}).await {
                Ok(bytes) => bytes,
                Err(error) => {
                    log::warn!("Desktop update download or signature verification failed: {error}");
                    return prompts.stop(UpdateStop::DownloadFailed).await;
                }
            };
            // Windows exits inside install(), so this is the final consent
            // on every platform. Never put restart approval after install.
            if !prompts.approve(&latest.version).await {
                return;
            }
            ready = Some((latest, bytes));
        }
    }
}

struct NativeUpdatePrompts<'a>(&'a tauri::AppHandle);

impl UpdatePrompts for NativeUpdatePrompts<'_> {
    async fn offer(&mut self, version: &str) -> bool {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
        show_message_dialog(
            update_dialog(
                self.0,
                format!(
                    "Version {} is available. Download the update? You will be asked before anything is installed.",
                    version
                ),
            )
            .title("Update Available")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Download".into(),
                "Not now".into(),
            )),
        )
        .await
    }

    async fn approve(&mut self, version: &str) -> bool {
        use tauri_plugin_dialog::MessageDialogButtons;
        show_message_dialog(
            update_dialog(
                self.0,
                format!(
                    "Install version {}? Desktop will close. Save your work and close terminal sessions first. It will not install while local commands or file operations are active. If Desktop does not reopen, open it yourself to confirm the version.",
                    version
                ),
            )
            .title("Ready to install")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Install now".into(),
                "Later".into(),
            )),
        )
        .await
    }

    async fn retry(&mut self, message: &str) -> bool {
        use tauri_plugin_dialog::MessageDialogButtons;
        show_message_dialog(
            update_dialog(
                self.0,
                format!(
                    "{}\n\nChoose Install now to try again. Desktop will close.",
                    message
                ),
            )
            .title("Update not started")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Install now".into(),
                "Later".into(),
            )),
        )
        .await
    }

    async fn stop(&mut self, outcome: UpdateStop) {
        use tauri_plugin_dialog::MessageDialogKind;
        const UNCHANGED: &str =
            "Your current app has not been changed. Choose Help > Check for Updates to try again.";
        let (title, kind, message) = match outcome {
            UpdateStop::CheckFailed(error) => (
                "Update Error",
                MessageDialogKind::Error,
                format!("Failed to check for updates: {error}\n\n{UNCHANGED}"),
            ),
            UpdateStop::NoLongerOffered => (
                "No Updates",
                MessageDialogKind::Info,
                format!("The update is no longer available. {UNCHANGED}"),
            ),
            UpdateStop::DownloadFailed => (
                "Update download failed",
                MessageDialogKind::Error,
                format!("The update could not be downloaded or verified. {UNCHANGED}"),
            ),
            UpdateStop::NotPrepared => (
                "Update not started",
                MessageDialogKind::Error,
                "The update could not be prepared. No installation was started.".to_string(),
            ),
            UpdateStop::InstallFailed(message) => {
                ("Update did not finish", MessageDialogKind::Error, message)
            }
        };
        let _ = show_message_dialog(update_dialog(self.0, message).title(title).kind(kind)).await;
    }
}

// Attach updater prompts to the app window. Parentless macOS alerts use a
// separate system notification surface and can leave the app awaiting an
// approval that is not visible in its window.
fn update_dialog(
    app: &tauri::AppHandle,
    message: impl Into<String>,
) -> tauri_plugin_dialog::MessageDialogBuilder<tauri::Wry> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = app.dialog().message(message);
    match app.get_webview_window("main") {
        Some(window) => dialog.parent(&window),
        None => dialog,
    }
}

/// Ends with the installer's own reason, so a full disk and a missing
/// permission no longer look the same. The reason stays short and on one line.
/// The innermost error is the reason: unpacking on macOS hides it behind the
/// name of the file it was writing.
fn install_failed_message(error: &dyn std::error::Error) -> String {
    const MAX_REASON_CHARS: usize = 200;
    let mut cause = error;
    while let Some(inner) = cause.source() {
        cause = inner;
    }
    let message = "The installer reported an error, and Desktop cannot confirm what changed. Close and reopen HackerAI Desktop to check its version before trying again.";
    let reason = cause.to_string();
    let reason = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    if reason.is_empty() {
        return message.to_string();
    }
    let mut short: String = reason.chars().take(MAX_REASON_CHARS).collect();
    if short.len() < reason.len() {
        short.push('…');
    }
    format!("{message}\n\nReason: {short}")
}

async fn check_for_updates(app: tauri::AppHandle, silent: bool) {
    let Some(_check) = update_safety::CheckGuard::acquire() else {
        return;
    };
    use tauri_plugin_dialog::MessageDialogKind;

    let directory = app.path().app_data_dir().ok();
    let current_version = app.package_info().version.to_string();
    let flow = UpdateFlow {
        updater: || app.updater_builder(),
        check_timeout: UPDATE_CHECK_TIMEOUT,
        download_timeout: UPDATE_DOWNLOAD_TIMEOUT,
        gate: UpdateGateRef::Static(&update_safety::UPDATE_GATE),
        directory: directory.as_deref(),
        current_version: &current_version,
    };
    match flow.check().await {
        Ok(Some(update)) => {
            save_update_check_timestamp(&app).await;
            log::info!("Update available: {}", update.version);
            let offered = update.version;
            let restart_app = app.clone();
            flow.run(
                &offered,
                &mut NativeUpdatePrompts(&app),
                move |update, bytes| {
                    update.install(bytes).map_err(|error| {
                        log::error!("Desktop update installation failed: {error}");
                        install_failed_message(&error)
                    })?;
                    restart_app.restart();
                },
            )
            .await;
        }
        Ok(None) => {
            save_update_check_timestamp(&app).await;
            if silent {
                log::info!("No updates available (auto-check)");
            } else {
                log::info!("No updates available");
                let _ = show_message_dialog(
                    update_dialog(&app, "You're running the latest version.")
                        .kind(MessageDialogKind::Info)
                        .title("No Updates"),
                )
                .await;
            }
        }
        Err(e) => {
            if silent {
                log::warn!("Auto-update check failed: {}", e);
            } else {
                log::error!("Failed to check for updates: {}", e);
                let _ = show_message_dialog(
                    update_dialog(&app, format!("Failed to check for updates: {}", e))
                        .kind(MessageDialogKind::Error)
                        .title("Update Error"),
                )
                .await;
            }
        }
    }
}

// ── PTY Commands ─────────────────────────────────────────────────────

type PtyState = std::sync::Arc<pty::PtyManager>;

const AUTHORIZED_PTY_CREATE_COMMAND: &str = "execute_authorized_pty_create";

struct AuthorizedPtyCreateRequest<R: tauri::Runtime> {
    state: PtyState,
    generation: u64,
    window: tauri::WebviewWindow<R>,
    authorization_id: String,
    message: serde_json::Value,
    on_data: tauri::ipc::Channel<String>,
}

impl<R: tauri::Runtime> AuthorizedPtyCreateRequest<R> {
    fn from_invoke(
        message: &tauri::ipc::InvokeMessage<R>,
        acl: &Option<Vec<tauri::utils::acl::resolved::ResolvedCommand>>,
    ) -> Result<Self, tauri::ipc::InvokeError> {
        use tauri::ipc::{CommandArg, CommandItem};
        let item = |key: &'static str| CommandItem {
            plugin: None,
            name: AUTHORIZED_PTY_CREATE_COMMAND,
            key,
            message,
            acl,
        };
        let state = tauri::State::<PtyState>::from_command(item("state"))?
            .inner()
            .clone();
        let generation = state.generation();
        Ok(Self {
            state,
            generation,
            window: CommandArg::from_command(item("window"))?,
            authorization_id: CommandArg::from_command(item("authorizationId"))?,
            message: CommandArg::from_command(item("message"))?,
            on_data: CommandArg::from_command(item("onData"))?,
        })
    }
}

/// Runs synchronously while the IPC is dispatched, so the PTY generation is
/// the sending page's even if authorization redemption or spawn runs after a
/// page replacement.
fn dispatch_authorized_pty_create<R: tauri::Runtime>(invoke: tauri::ipc::Invoke<R>) -> bool {
    let tauri::ipc::Invoke {
        message,
        resolver,
        acl,
    } = invoke;
    match AuthorizedPtyCreateRequest::from_invoke(&message, &acl) {
        Ok(request) => respond_authorized_pty_create(resolver, request),
        Err(error) => resolver.invoke_error(error),
    }
    true
}

fn respond_authorized_pty_create<R: tauri::Runtime>(
    resolver: tauri::ipc::InvokeResolver<R>,
    request: AuthorizedPtyCreateRequest<R>,
) {
    resolver.respond_async(async move {
        execute_authorized_pty_create(request)
            .await
            .map_err(tauri::ipc::InvokeError::from)
    });
}

#[allow(clippy::too_many_arguments)]
async fn execute_pty_create(
    manager: PtyState,
    expected_generation: Option<u64>,
    session_id: String,
    command: String,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    on_data: tauri::ipc::Channel<String>,
) -> Result<pty::PtyCreateResult, String> {
    if expected_generation.is_some_and(|expected| expected != manager.generation()) {
        return Err(stream_lifecycle::PAGE_REPLACED.to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        manager.create_in_generation(
            expected_generation,
            session_id,
            command,
            cols,
            rows,
            cwd,
            env,
            on_data,
        )
    })
    .await
    .map_err(|error| format!("PTY create task failed: {}", error))?
}

#[tauri::command]
async fn execute_pty_input(
    state: tauri::State<'_, PtyState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let writer = state.input_writer(&session_id)?;
    // Backpressure must not hold manager locks or block a Tauri async worker.
    tauri::async_runtime::spawn_blocking(move || pty::PtyManager::write_input(writer, &data))
        .await
        .map_err(|error| format!("PTY input task failed: {}", error))?
}

#[tauri::command]
async fn execute_pty_resize(
    state: tauri::State<'_, PtyState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let master = state.master(&session_id)?;
    // ConPTY ResizePseudoConsole can block on conhost.exe under backpressure;
    // never hold manager locks or block a Tauri async worker.
    tauri::async_runtime::spawn_blocking(move || pty::PtyManager::resize_master(master, cols, rows))
        .await
        .map_err(|error| format!("PTY resize task failed: {}", error))?
}

#[tauri::command]
async fn execute_pty_kill(
    state: tauri::State<'_, PtyState>,
    session_id: String,
) -> Result<(), String> {
    state.kill(&session_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedPtyCreate {
    session_id: String,
    command: String,
    cols: Option<u16>,
    rows: Option<u16>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedPtyInput {
    session_id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedPtyResize {
    session_id: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedPtyKill {
    session_id: String,
}

async fn execute_authorized_pty_create<R: tauri::Runtime>(
    request: AuthorizedPtyCreateRequest<R>,
) -> Result<pty::PtyCreateResult, String> {
    let AuthorizedPtyCreateRequest {
        state,
        generation,
        window,
        authorization_id,
        message,
        on_data,
    } = request;
    let message = redeem_authorized_message(&authorization_id, message, &window).await?;
    authorized_operation_type(&message, &["pty_create"])?;
    let request: AuthorizedPtyCreate =
        serde_json::from_value(message).map_err(|_| "Invalid authorized PTY".to_string())?;
    execute_pty_create(
        state,
        Some(generation),
        request.session_id,
        request.command,
        request.cols.unwrap_or(80),
        request.rows.unwrap_or(24),
        request.cwd,
        request.env,
        on_data,
    )
    .await
}

#[tauri::command]
async fn execute_authorized_pty_input(
    state: tauri::State<'_, PtyState>,
    window: tauri::WebviewWindow,
    authorization_id: String,
    message: serde_json::Value,
) -> Result<(), String> {
    let message = redeem_authorized_message(&authorization_id, message, &window).await?;
    authorized_operation_type(&message, &["pty_input"])?;
    let request: AuthorizedPtyInput =
        serde_json::from_value(message).map_err(|_| "Invalid authorized PTY input".to_string())?;
    execute_pty_input(state, request.session_id, request.data).await
}

#[tauri::command]
async fn execute_authorized_pty_resize(
    state: tauri::State<'_, PtyState>,
    window: tauri::WebviewWindow,
    authorization_id: String,
    message: serde_json::Value,
) -> Result<(), String> {
    let message = redeem_authorized_message(&authorization_id, message, &window).await?;
    authorized_operation_type(&message, &["pty_resize"])?;
    let request: AuthorizedPtyResize =
        serde_json::from_value(message).map_err(|_| "Invalid authorized PTY resize".to_string())?;
    execute_pty_resize(state, request.session_id, request.cols, request.rows).await
}

#[tauri::command]
async fn execute_authorized_pty_kill(
    state: tauri::State<'_, PtyState>,
    window: tauri::WebviewWindow,
    authorization_id: String,
    message: serde_json::Value,
) -> Result<(), String> {
    let message = redeem_authorized_message(&authorization_id, message, &window).await?;
    authorized_operation_type(&message, &["pty_kill"])?;
    let request: AuthorizedPtyKill =
        serde_json::from_value(message).map_err(|_| "Invalid authorized PTY kill".to_string())?;
    execute_pty_kill(state, request.session_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorized_operation_digest_matches_server_canonical_json() {
        let message = serde_json::json!({
            "type": "command",
            "commandId": "cmd-1",
            "command": "printf safe",
            "env": { "B": "2", "A": "1" },
            "targetConnectionId": "desktop-1",
        });
        assert_eq!(
            authorized_message_digest(&message).unwrap(),
            "ff460f40034c348f7eba59c682589ea4af814bb8287bc49c3a44ab46b6e53405"
        );
        let unicode = serde_json::json!({
            "type": "command",
            "command": "printf 'π\\n' && echo 🔒",
            "env": { "LANG": "en_US.UTF-8" },
        });
        assert_eq!(
            authorized_message_digest(&unicode).unwrap(),
            "7ac733d7b148971df6b6f1c0b540f44d1bfb5c2517b2dc5c8008eb334426e080"
        );
    }

    #[test]
    fn authorization_uses_the_loaded_trusted_origin() {
        let production = url::Url::parse("https://hackerai.co/chat/task").unwrap();
        assert_eq!(
            desktop_authorization_endpoint(&production).unwrap(),
            "https://hackerai.co/api/desktop/authorized-operation"
        );
        let local = url::Url::parse("http://localhost:3000/chat/task").unwrap();
        assert_eq!(
            desktop_authorization_endpoint(&local).ok().as_deref(),
            cfg!(debug_assertions)
                .then_some("http://localhost:3000/api/desktop/authorized-operation")
        );
        let untrusted = url::Url::parse("https://hackerai.co.evil.invalid/").unwrap();
        assert!(desktop_authorization_endpoint(&untrusted).is_err());
    }

    #[test]
    fn authorization_send_diagnostics_classify_origin_and_parse_optional_channel() {
        use authorization_send_diagnostics::OriginClass;
        for (url, class) in [
            (
                "https://hackerai.co/chat/task",
                OriginClass::CanonicalProduction,
            ),
            ("https://hackerai.co:8443/", OriginClass::OtherAllowed),
            ("http://localhost:3000/chat", OriginClass::Localhost),
            ("https://preview.example.test/", OriginClass::OtherAllowed),
            ("data:text/plain,hackerai.co", OriginClass::Unknown),
        ] {
            assert_eq!(
                authorization_origin_class(&url::Url::parse(url).unwrap()),
                class
            );
        }
        assert!(
            authorization_diagnostic_channel_id(Some(serde_json::json!("__CHANNEL__:7"))).is_some()
        );
        for value in [
            None,
            Some(serde_json::Value::Null),
            Some(serde_json::json!(7)),
            Some(serde_json::json!("7")),
            Some(serde_json::json!("__CHANNEL__:x")),
            Some(serde_json::json!({ "id": 7 })),
        ] {
            assert!(authorization_diagnostic_channel_id(value).is_none());
        }
    }

    // The published v1 command ABI has no cause-channel argument. Exercise that
    // ABI with the pinned Tauri binding, rather than assuming extra arguments
    // from a newer frontend are ignored. No native process can run here.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn legacy_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (on_event, on_authorization_diagnostic);
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published send-and-cause ABI has no response-channel argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn cause_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published send, cause and response ABI has no mitigation argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn response_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published send, cause, response and mitigation ABI has no transport
    // argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn mitigation_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
        on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
            on_authorization_mitigation_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published ABI with the transport argument has no IO supplement
    // argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn transport_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
        on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
        on_authorization_transport_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
            on_authorization_mitigation_diagnostic,
            on_authorization_transport_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published ABI with the IO supplement argument has no connector
    // argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn io_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
        on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
        on_authorization_transport_diagnostic: Option<serde_json::Value>,
        on_authorization_io_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
            on_authorization_mitigation_diagnostic,
            on_authorization_transport_diagnostic,
            on_authorization_io_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published ABI with the connector argument has no response-read
    // argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn connector_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
        on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
        on_authorization_transport_diagnostic: Option<serde_json::Value>,
        on_authorization_io_diagnostic: Option<serde_json::Value>,
        on_authorization_connector_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
            on_authorization_mitigation_diagnostic,
            on_authorization_transport_diagnostic,
            on_authorization_io_diagnostic,
            on_authorization_connector_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    // The published ABI with the response-read argument has no stream fence
    // opt-in argument.
    #[tauri::command(rename = "execute_authorized_stream_command")]
    async fn response_read_authorized_command_fixture<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        authorization_id: String,
        message: serde_json::Value,
        on_event: tauri::ipc::Channel<StreamEvent>,
        on_authorization_diagnostic: Option<serde_json::Value>,
        on_authorization_cause_diagnostic: Option<serde_json::Value>,
        on_authorization_response_diagnostic: Option<serde_json::Value>,
        on_authorization_mitigation_diagnostic: Option<serde_json::Value>,
        on_authorization_transport_diagnostic: Option<serde_json::Value>,
        on_authorization_io_diagnostic: Option<serde_json::Value>,
        on_authorization_connector_diagnostic: Option<serde_json::Value>,
        on_authorization_response_read_diagnostic: Option<serde_json::Value>,
    ) -> Result<(), String> {
        let _ = (
            on_event,
            on_authorization_diagnostic,
            on_authorization_cause_diagnostic,
            on_authorization_response_diagnostic,
            on_authorization_mitigation_diagnostic,
            on_authorization_transport_diagnostic,
            on_authorization_io_diagnostic,
            on_authorization_connector_diagnostic,
            on_authorization_response_read_diagnostic,
        );
        redeem_authorized_message(&authorization_id, message, &window)
            .await
            .map(|_| ())
    }

    #[test]
    fn authorized_stream_command_fence_opt_in_keeps_original_command_errors() {
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
        // As above: an untrusted loaded page, so no POST can be attempted.
        for abi in ["response_read", "current"] {
            let builder = mock_builder().manage(StreamCommandState::default());
            let builder = match abi {
                "response_read" => builder.invoke_handler(tauri::generate_handler![
                    response_read_authorized_command_fixture
                ]),
                _ => builder.invoke_handler(with_authorized_stream_dispatch(|_| false)),
            };
            let app = builder.build(app_context()).unwrap();
            let untrusted_page =
                tauri::WebviewUrl::External("https://untrusted.invalid/".parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", untrusted_page)
                .build()
                .unwrap();
            // Authorization rejects first, so even the opt-in keeps its string.
            let optional = [
                None,
                Some(serde_json::Value::Null),
                Some(serde_json::json!(false)),
                Some(serde_json::json!("true")),
                Some(serde_json::json!(1)),
                Some(serde_json::json!({ "value": true })),
                Some(serde_json::json!(true)),
            ];
            for (id, expected) in [
                (
                    "invalid".to_string(),
                    "Invalid Desktop operation authorization",
                ),
                (
                    "a".repeat(64),
                    "Desktop origin is not allowed for native authorization",
                ),
            ] {
                // The origin opt-in alone, and beside the cleanup, Windows
                // taskkill, root report, owner phase, stop request source and
                // read timing connector opt-ins and all ten current channels.
                for with_others in [false, true] {
                    for fence in &optional {
                        let mut body = serde_json::json!({
                            "authorizationId": id,
                            "message": { "type": "command", "commandId": "synthetic", "command": "true" },
                            "onEvent": "__CHANNEL__:1",
                        });
                        if with_others {
                            for (slot, key) in [
                                "onAuthorizationDiagnostic",
                                "onAuthorizationCauseDiagnostic",
                                "onAuthorizationResponseDiagnostic",
                                "onAuthorizationMitigationDiagnostic",
                                "onAuthorizationTransportDiagnostic",
                                "onAuthorizationIoDiagnostic",
                                "onAuthorizationConnectorDiagnostic",
                                "onAuthorizationResponseReadDiagnostic",
                                "onAuthorizationResponseReadTimingDiagnostic",
                                // An older ABI ignores the challenge channel.
                                "onAuthorizationChallengeDiagnostic",
                            ]
                            .into_iter()
                            .enumerate()
                            {
                                body[key] = serde_json::json!(format!("__CHANNEL__:{}", slot + 2));
                            }
                        }
                        if let Some(value) = fence {
                            body["includeStreamFenceOrigin"] = value.clone();
                            if with_others {
                                body["includeStreamFenceCleanup"] = value.clone();
                                body["includeStreamFenceWindowsTaskkill"] = value.clone();
                                body["includeStreamFenceWindowsTaskkillRootReport"] = value.clone();
                                body["includeStreamFenceCancelWaitOwnerPhase"] = value.clone();
                                body["includeStreamFenceStopRequestSource"] = value.clone();
                                body["includeStreamFenceDarwinStop"] = value.clone();
                                body["includeStreamFenceProcessErrorSource"] = value.clone();
                                body["includeStreamFenceUnprovenLaunch"] = value.clone();
                                body["includeStreamFenceResumeCount"] = value.clone();
                                body["includeResponseReadTimingConnector"] = value.clone();
                                body["includeConnectorTcpProgress"] = value.clone();
                                body["includeConnectorTcpTiming"] = value.clone();
                                body["includeConnectorPoolCheckout"] = value.clone();
                                body["includeConnectorClientRetirement"] = value.clone();
                            }
                        }
                        let response = get_ipc_response(
                            &window,
                            tauri::webview::InvokeRequest {
                                cmd: AUTHORIZED_STREAM_COMMAND.into(),
                                callback: tauri::ipc::CallbackFn(0),
                                error: tauri::ipc::CallbackFn(1),
                                url: "https://hackerai.co/".parse().unwrap(),
                                body: tauri::ipc::InvokeBody::Json(body),
                                headers: Default::default(),
                                invoke_key: INVOKE_KEY.to_string(),
                            },
                        )
                        .map(|_| ());
                        assert_eq!(
                            response,
                            Err(serde_json::json!(expected)),
                            "{abi} {fence:?} {with_others}"
                        );
                    }
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_fence_rejection_carries_receipts_only_when_opted_in() {
        use crate::platform::TaskkillFailure;
        use crate::stream_lifecycle::CleanupFailure;
        use serde_json::{json, Value};
        use std::num::NonZeroI32;
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let with_origin = |origin: &str| {
            json!({
                "message": stream_lifecycle::STOP_UNCONFIRMED,
                "streamFence": { "version": 1, "origin": origin },
            })
        };
        let missing = with_origin("owner_outcome_missing");
        let stopped = with_origin("owner_stop_requested");
        let mut with_cleanup = stopped.clone();
        with_cleanup["streamFenceCleanup"] =
            json!({ "version": 1, "failure": "tree_and_leader_wait_failed" });
        let mut tree_cleanup = stopped.clone();
        tree_cleanup["streamFenceCleanup"] = json!({ "version": 1, "failure": "tree_unconfirmed" });
        let with_receipt = |receipt: Value| {
            let mut rejection = tree_cleanup.clone();
            rejection["streamFenceWindowsTaskkill"] = receipt;
            rejection
        };
        let with_taskkill = with_receipt(
            json!({ "version": 1, "outcome": "nonzero_exit", "exitCode": -1_073_741_510 }),
        );
        let with_unclassified = with_receipt(json!({
            "version": 2,
            "outcome": "nonzero_exit",
            "exitCode": -1_073_741_510,
            "rootReport": "unclassified",
        }));
        let not_found_v1 =
            with_receipt(json!({ "version": 1, "outcome": "nonzero_exit", "exitCode": 128 }));
        let not_found_v2 = with_receipt(json!({
            "version": 2,
            "outcome": "nonzero_exit",
            "exitCode": 128,
            "rootReport": "requested_pid_not_found",
        }));
        let output_error = with_receipt(json!({ "version": 1, "outcome": "output_error" }));
        let windows_exit = Some(TaskkillFailure::NonzeroExit(NonZeroI32::new(
            -1_073_741_510,
        )));
        let yes = || Some(json!(true));
        let fences = [
            // A fence without a recorded leg keeps the exact v1 shapes, even
            // with the newer opt-ins.
            (
                None,
                vec![
                    (yes(), None, None, None, &missing),
                    (yes(), yes(), None, None, &missing),
                    (yes(), yes(), yes(), None, &missing),
                    (yes(), yes(), yes(), yes(), &missing),
                    (None, None, None, None, &exact),
                    (Some(json!(false)), None, None, None, &exact),
                    (Some(json!("true")), None, None, None, &exact),
                    (Some(json!(1)), None, None, None, &exact),
                    (Some(Value::Null), None, None, None, &exact),
                    (None, yes(), None, None, &exact),
                    (None, yes(), yes(), None, &exact),
                    (None, yes(), yes(), yes(), &exact),
                ],
            ),
            // A stop request's leg needs both literal opt-ins; the cleanup
            // opt-in alone never changes the exact string. A taskkill failure
            // reported beside a leader-wait failure is never recorded.
            (
                Some((CleanupFailure::TreeAndLeaderWaitFailed, windows_exit)),
                vec![
                    (yes(), yes(), None, None, &with_cleanup),
                    (yes(), yes(), yes(), None, &with_cleanup),
                    (yes(), yes(), yes(), yes(), &with_cleanup),
                    (yes(), None, None, None, &stopped),
                    (yes(), Some(json!(false)), None, None, &stopped),
                    (yes(), Some(json!("true")), None, None, &stopped),
                    (yes(), Some(json!(1)), None, None, &stopped),
                    (yes(), Some(Value::Null), None, None, &stopped),
                    (None, yes(), None, None, &exact),
                    (Some(json!(false)), yes(), None, None, &exact),
                    (None, None, None, None, &exact),
                ],
            ),
            // The tree-only leg's taskkill failure needs all three literal
            // opt-ins; otherwise every earlier negotiated shape is unchanged.
            // Its v2 receipt needs a fourth literal opt-in beside them; an
            // older frontend that omits it keeps the exact v1 receipt.
            (
                Some((CleanupFailure::TreeUnconfirmed, windows_exit)),
                vec![
                    (yes(), yes(), yes(), yes(), &with_unclassified),
                    (yes(), yes(), yes(), None, &with_taskkill),
                    (yes(), yes(), yes(), Some(json!(false)), &with_taskkill),
                    (yes(), yes(), yes(), Some(json!("true")), &with_taskkill),
                    (yes(), yes(), yes(), Some(json!(1)), &with_taskkill),
                    (yes(), yes(), yes(), Some(Value::Null), &with_taskkill),
                    (yes(), yes(), None, None, &tree_cleanup),
                    (yes(), yes(), None, yes(), &tree_cleanup),
                    (yes(), yes(), Some(json!(false)), None, &tree_cleanup),
                    (yes(), yes(), Some(json!("true")), None, &tree_cleanup),
                    (yes(), yes(), Some(json!(1)), None, &tree_cleanup),
                    (
                        yes(),
                        yes(),
                        Some(json!({ "value": true })),
                        None,
                        &tree_cleanup,
                    ),
                    (yes(), yes(), Some(Value::Null), None, &tree_cleanup),
                    (yes(), None, yes(), yes(), &stopped),
                    (None, yes(), yes(), yes(), &exact),
                    (None, None, yes(), None, &exact),
                    (None, None, None, yes(), &exact),
                ],
            ),
            // The classified report: v2 only with all four opt-ins, and
            // otherwise the exact v1 bytes of its exit 128.
            (
                Some((
                    CleanupFailure::TreeUnconfirmed,
                    Some(TaskkillFailure::RequestedPidNotFound),
                )),
                vec![
                    (yes(), yes(), yes(), yes(), &not_found_v2),
                    (yes(), yes(), yes(), None, &not_found_v1),
                    (yes(), yes(), yes(), Some(json!("true")), &not_found_v1),
                    (yes(), yes(), None, yes(), &tree_cleanup),
                    (None, yes(), yes(), yes(), &exact),
                ],
            ),
            // A failure without a code has no v2 receipt: v1 even when asked.
            (
                Some((
                    CleanupFailure::TreeUnconfirmed,
                    Some(TaskkillFailure::OutputError),
                )),
                vec![
                    (yes(), yes(), yes(), yes(), &output_error),
                    (yes(), yes(), yes(), None, &output_error),
                ],
            ),
        ];
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        let mut next_authorization = 0u32;
        for (stop_failure, cases) in fences {
            // A recorded first source never changes any shape without its own
            // opt-in, which none of these earlier frontends send.
            let state = tauri::async_runtime::block_on(fenced_stream_state(
                stop_failure,
                stream_lifecycle::StopRequestSource::CancelIpc,
            ));
            // Each case also with the owner phase opt-in: no other origin
            // ever carries a phase, so every shape is unchanged by it.
            let cases: Vec<_> = cases
                .into_iter()
                .flat_map(|case| [(case.clone(), None), (case, yes())])
                .collect();
            let count = cases.len();
            let (port, approvals) = approve_authorizations(count);
            let app = mock_builder()
                .manage(state)
                .invoke_handler(with_authorized_stream_dispatch(|_| false))
                .build(app_context())
                .unwrap();
            let page =
                tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
                .build()
                .unwrap();
            for (
                (origin_opt_in, cleanup_opt_in, taskkill_opt_in, root_report_opt_in, expected),
                phase_opt_in,
            ) in cases
            {
                next_authorization += 1;
                let authorization = format!("{next_authorization:064x}");
                let label = format!(
                    "{stop_failure:?} {origin_opt_in:?} {cleanup_opt_in:?} {taskkill_opt_in:?} \
                     {root_report_opt_in:?} {phase_opt_in:?}"
                );
                let mut body = json!({
                    "authorizationId": authorization,
                    "message": { "type": "command", "commandId": authorization, "command": command },
                    "onEvent": "__CHANNEL__:1",
                });
                if let Some(value) = origin_opt_in {
                    body["includeStreamFenceOrigin"] = value;
                }
                if let Some(value) = cleanup_opt_in {
                    body["includeStreamFenceCleanup"] = value;
                }
                if let Some(value) = taskkill_opt_in {
                    body["includeStreamFenceWindowsTaskkill"] = value;
                }
                if let Some(value) = root_report_opt_in {
                    body["includeStreamFenceWindowsTaskkillRootReport"] = value;
                }
                if let Some(value) = phase_opt_in {
                    body["includeStreamFenceCancelWaitOwnerPhase"] = value;
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: AUTHORIZED_STREAM_COMMAND.into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ());
                // The signed message is redeemed once, then the launch is
                // fenced with the exact original message; only literal `true`
                // adds the closed origin, with a second literal `true` a
                // stop request's recorded leg, with a third its recorded
                // taskkill failure, and with a fourth that failure's v2
                // receipt when it has one, beside it.
                assert_eq!(response, Err(expected.clone()), "{label}");
            }
            assert_eq!(approvals.load(Ordering::SeqCst), count);
        }
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[test]
    fn authorization_stream_command_optional_diagnostics_keep_original_command_errors() {
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
        // The compiled ACL admits the trusted IPC origin, while the loaded page
        // is untrusted for authorization: no POST can be attempted.
        for abi in [
            "v1",
            "cause",
            "response",
            "mitigation",
            "transport",
            "io",
            "connector",
            "current",
        ] {
            let builder = mock_builder().manage(StreamCommandState::default());
            let builder = match abi {
                "v1" => builder
                    .invoke_handler(tauri::generate_handler![legacy_authorized_command_fixture]),
                "cause" => builder
                    .invoke_handler(tauri::generate_handler![cause_authorized_command_fixture]),
                "response" => builder.invoke_handler(tauri::generate_handler![
                    response_authorized_command_fixture
                ]),
                "mitigation" => builder.invoke_handler(tauri::generate_handler![
                    mitigation_authorized_command_fixture
                ]),
                "transport" => builder.invoke_handler(tauri::generate_handler![
                    transport_authorized_command_fixture
                ]),
                "io" => {
                    builder.invoke_handler(tauri::generate_handler![io_authorized_command_fixture])
                }
                "connector" => builder.invoke_handler(tauri::generate_handler![
                    connector_authorized_command_fixture
                ]),
                // The production synchronous dispatcher.
                _ => builder.invoke_handler(with_authorized_stream_dispatch(|_| false)),
            };
            let app = builder.build(app_context()).unwrap();
            let untrusted_page =
                tauri::WebviewUrl::External("https://untrusted.invalid/".parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", untrusted_page)
                .build()
                .unwrap();
            type Optional = Option<serde_json::Value>;
            type Optionals = (
                Optional,
                Optional,
                Optional,
                Optional,
                Optional,
                Optional,
                Optional,
                Optional,
            );
            let invoke = |id: &str,
                          (
                diagnostic,
                cause,
                response,
                mitigation,
                transport,
                io,
                connector,
                read,
            ): Optionals| {
                let mut body = serde_json::json!({
                    "authorizationId": id,
                    "message": { "type": "command", "commandId": "synthetic", "command": "true" },
                    "onEvent": "__CHANNEL__:1",
                });
                if let Some(value) = diagnostic {
                    body["onAuthorizationDiagnostic"] = value;
                }
                if let Some(value) = cause {
                    body["onAuthorizationCauseDiagnostic"] = value;
                }
                if let Some(value) = response {
                    body["onAuthorizationResponseDiagnostic"] = value;
                }
                if let Some(value) = mitigation {
                    body["onAuthorizationMitigationDiagnostic"] = value;
                }
                if let Some(value) = transport {
                    body["onAuthorizationTransportDiagnostic"] = value;
                }
                if let Some(value) = io {
                    body["onAuthorizationIoDiagnostic"] = value;
                }
                if let Some(value) = connector {
                    body["onAuthorizationConnectorDiagnostic"] = value;
                }
                if let Some(value) = read {
                    body["onAuthorizationResponseReadDiagnostic"] = value;
                }
                get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: "execute_authorized_stream_command".into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ())
            };
            let optional = [
                None,
                Some(serde_json::Value::Null),
                Some(serde_json::json!(42)),
                Some(serde_json::json!("not-a-channel")),
                Some(serde_json::json!("__CHANNEL__:2")),
            ];
            // Each optional channel alone, the published send-and-cause pair,
            // three- to seven-channel sets, then all eight together as current
            // frontends send them. Older fixtures receive the newer arguments
            // as unknown extras.
            let channel = |id: u8| Some(serde_json::json!(format!("__CHANNEL__:{id}")));
            let alone = |slot: usize, value: &Optional| {
                let mut optionals: [Optional; 8] = Default::default();
                optionals[slot] = value.clone();
                let [a, b, c, d, e, f, g, h] = optionals;
                (a, b, c, d, e, f, g, h)
            };
            let first = |count: u8| {
                let mut optionals: [Optional; 8] = Default::default();
                for (slot, id) in (2..2 + count).enumerate() {
                    optionals[slot] = channel(id);
                }
                let [a, b, c, d, e, f, g, h] = optionals;
                (a, b, c, d, e, f, g, h)
            };
            let variants: Vec<Optionals> = (0..8)
                .flat_map(|slot| optional.iter().map(move |value| alone(slot, value)))
                .chain((2..=8).map(first))
                .collect();
            for variant in variants.clone() {
                assert_eq!(
                    invoke("invalid", variant),
                    Err(serde_json::json!("Invalid Desktop operation authorization"))
                );
            }
            let valid_id = "a".repeat(64);
            for variant in variants.clone() {
                assert_eq!(
                    invoke(&valid_id, variant),
                    Err(serde_json::json!(
                        "Desktop origin is not allowed for native authorization"
                    ))
                );
            }
        }
    }

    /// Approves `count` authorization requests, as the production endpoint
    /// would, and counts them.
    #[cfg(unix)]
    fn approve_authorizations(
        count: usize,
    ) -> (u16, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let approvals = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = approvals.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(count) {
                let Ok(mut stream) = stream else { return };
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                // Read the headers and the declared JSON body before replying.
                loop {
                    let Ok(n) = stream.read(&mut buf) else { break };
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&request).to_ascii_lowercase();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let body = br#"{"approved":true}"#;
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(body);
            }
        });
        (port, approvals)
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_keeps_dispatching_page_when_first_poll_follows_replacement() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};

        type Held = Option<(
            tauri::ipc::InvokeResolver<MockRuntime>,
            AuthorizedStreamRequest<MockRuntime>,
        )>;
        let scratch = unique_test_dir("dispatch-race");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let (port, approvals) = approve_authorizations(2);
        let hold_next = Arc::new(AtomicBool::new(true));
        let held: Arc<Mutex<Held>> = Arc::default();
        let app = mock_builder()
            .manage(StreamCommandState::default())
            .invoke_handler({
                let (hold_next, held) = (hold_next.clone(), held.clone());
                move |invoke: tauri::ipc::Invoke<MockRuntime>| {
                    if !hold_next.swap(false, Ordering::SeqCst) {
                        return dispatch_authorized_stream_command(invoke);
                    }
                    // The dispatcher's synchronous half, with its spawn held
                    // back so the first poll deterministically follows a
                    // replacement, as it can when the runtime is busy.
                    let tauri::ipc::Invoke {
                        message,
                        resolver,
                        acl,
                    } = invoke;
                    let request = AuthorizedStreamRequest::from_invoke(&message, &acl).unwrap();
                    *held.lock().unwrap() = Some((resolver, request));
                    true
                }
            })
            .build(app_context())
            .unwrap();
        let page =
            tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
            .build()
            .unwrap();
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        let request = |authorization: &str, command_id: &str| tauri::webview::InvokeRequest {
            cmd: AUTHORIZED_STREAM_COMMAND.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "https://hackerai.co/".parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                "authorizationId": authorization.repeat(64),
                "message": { "type": "command", "commandId": command_id, "command": command },
                "onEvent": "__CHANNEL__:1",
            })),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };

        // The old page's IPC is dispatched (ACL, then the handler) ...
        let streams = app.state::<StreamCommandState>().inner().clone();
        let old_page = streams.admit();
        let (responded, response) = std::sync::mpsc::channel();
        window.clone().on_message(
            request("a", "from-replaced-page"),
            Box::new(move |_, _, result, _, _| {
                let _ = responded.send(result);
            }),
        );
        let (resolver, held_request) = held.lock().unwrap().take().expect("dispatched");
        assert_eq!(held_request.admission, old_page);
        // ... then the page commits a replacement before the work first runs.
        invalidate_page_generation(app.handle(), "test replacement");
        respond_authorized_stream_command(resolver, held_request);
        match response.recv_timeout(Duration::from_secs(30)).unwrap() {
            tauri::ipc::InvokeResponse::Err(tauri::ipc::InvokeError(error)) => {
                assert_eq!(error, serde_json::json!(stream_lifecycle::PAGE_REPLACED))
            }
            other => panic!("the replaced page's command was not fenced: {other:?}"),
        }
        // Redemption is unchanged and still happened; only the launch is fenced.
        assert_eq!(approvals.load(Ordering::SeqCst), 1);
        assert!(!marker.exists(), "the replaced page's command ran");

        // The current page's request runs once through the production dispatcher.
        assert_eq!(
            get_ipc_response(&window, request("b", "from-current-page")).map(|_| ()),
            Ok(())
        );
        assert_eq!(approvals.load(Ordering::SeqCst), 2);
        assert_eq!(fs::read_to_string(&marker).unwrap(), "ran\n");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_stream_command_keeps_stdin_output_and_exit_contracts_per_page() {
        let state = StreamCommandState::default();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = events.clone();
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().unwrap().push(json);
            }
            Ok(())
        });
        execute_stream_command(
            &state,
            state.admit(),
            "contract".into(),
            "cat; printf 'err\\n' >&2; exit 3".into(),
            None,
            None,
            Some("aGVsbG8=".into()),
            Some("base64".into()),
            Some(30_000),
            channel.clone(),
        )
        .await
        .unwrap();
        let received = events.lock().unwrap().clone();
        assert!(received.contains(&r#"{"type":"stdout","data":"hello"}"#.to_string()));
        assert!(received.contains(&r#"{"type":"stderr","data":"err\n"}"#.to_string()));
        assert_eq!(
            received.last().map(String::as_str),
            Some(r#"{"type":"exit","exitCode":3}"#)
        );

        // A request admitted by a replaced page fails without any output.
        let stale = state.admit();
        state.invalidate();
        events.lock().unwrap().clear();
        assert_eq!(
            execute_stream_command(
                &state,
                stale,
                "stale".into(),
                "echo should-not-run".into(),
                None,
                None,
                None,
                None,
                None,
                channel,
            )
            .await,
            Err(stream_lifecycle::PAGE_REPLACED.to_string())
        );
        assert!(events.lock().unwrap().is_empty());
    }

    /// A stream lifecycle with its own update gate, fenced the way a real owner
    /// released before recording an outcome fences it, or with `stop_failure`
    /// the way a stop request first made by `source` whose cleanup reported
    /// that leg, and tree stop that taskkill failure, does.
    #[cfg(unix)]
    async fn fenced_stream_state(
        stop_failure: Option<(
            stream_lifecycle::CleanupFailure,
            Option<platform::TaskkillFailure>,
        )>,
        source: stream_lifecycle::StopRequestSource,
    ) -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state.launch(state.admit(), "released", cmd).await.unwrap() {
            stream_lifecycle::Launch::Started(mut owned) => match stop_failure {
                Some((failure, detail)) => {
                    owned
                        .release_stop_unconfirmed(failure, detail, source)
                        .await
                }
                None => {
                    let _ = owned.child.wait().await;
                    drop(owned);
                }
            },
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    /// As `fenced_stream_state`, with `tree` as the stop's tree stop failure,
    /// as `terminate_owned` records it.
    #[cfg(unix)]
    async fn probed_stream_state(
        failure: stream_lifecycle::CleanupFailure,
        tree: Option<platform::TreeStopFailure>,
        source: stream_lifecycle::StopRequestSource,
    ) -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state.launch(state.admit(), "released", cmd).await.unwrap() {
            stream_lifecycle::Launch::Started(owned) => {
                owned.release_stop_after(failure, tree, source).await
            }
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    /// A stream lifecycle with its own update gate, first fenced by a
    /// cancellation wait that timed out before its owner started `run`. The
    /// owner is then released without an outcome, which never replaces it.
    #[cfg(unix)]
    async fn cancel_wait_fenced_stream_state() -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state.launch(state.admit(), "held", cmd).await.unwrap() {
            stream_lifecycle::Launch::Started(mut owned) => {
                state.time_out_cancel_wait(&owned);
                let _ = owned.child.wait().await;
                drop(owned);
            }
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    /// A stream lifecycle with its own update gate, fenced the way a real
    /// owner's own timeout whose `graceful_kill` reported `killed` fences it.
    #[cfg(unix)]
    async fn timeout_fenced_stream_state(killed: platform::GracefulKill) -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state.launch(state.admit(), "timed-out", cmd).await.unwrap() {
            stream_lifecycle::Launch::Started(owned) => owned.release_timeout(killed).await,
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn authorized_stream_rejection_adds_a_timeouts_own_taskkill_receipt_only_when_opted_in() {
        use crate::platform::{GracefulKill, LeaderWait, TaskkillFailure};
        use serde_json::{json, Value};
        use std::num::NonZeroI32;

        let timeout = json!({
            "message": stream_lifecycle::STOP_UNCONFIRMED,
            "streamFence": { "version": 1, "origin": "owner_timeout" },
        });
        let with_cleanup = |failure: &str| {
            let mut rejection = timeout.clone();
            rejection["streamFenceCleanup"] = json!({ "version": 1, "failure": failure });
            rejection
        };
        let tree_cleanup = with_cleanup("tree_unconfirmed");
        let with_receipt = |receipt: Value| {
            let mut rejection = tree_cleanup.clone();
            rejection["streamFenceWindowsTaskkill"] = receipt;
            rejection
        };
        let not_found_v1 =
            with_receipt(json!({ "version": 1, "outcome": "nonzero_exit", "exitCode": 128 }));
        let not_found_v2 = with_receipt(json!({
            "version": 2,
            "outcome": "nonzero_exit",
            "exitCode": 128,
            "rootReport": "requested_pid_not_found",
        }));
        let unclassified_v2 = with_receipt(json!({
            "version": 2,
            "outcome": "nonzero_exit",
            "exitCode": 128,
            "rootReport": "unclassified",
        }));
        let output_error = with_receipt(json!({ "version": 1, "outcome": "output_error" }));
        let killed = |tree_stopped, leader, taskkill| GracefulKill {
            tree_stopped,
            leader,
            taskkill,
        };
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        // [origin, cleanup, taskkill, root report, owner phase, stop source,
        // Darwin stop]
        let all = [true; 7];
        let without_source = [true, true, true, true, true, false, true];
        let v1_only = [true, true, true, false, true, true, true];
        let no_taskkill = [true, true, false, true, true, true, true];
        let origin_only = [true, false, true, true, true, true, true];
        let none = [false, true, true, true, true, true, true];
        let fences = [
            (
                killed(
                    false,
                    LeaderWait::Reaped,
                    Some(TaskkillFailure::RequestedPidNotFound),
                ),
                vec![
                    // Never a source, even with every opt-in.
                    (all, &not_found_v2),
                    (without_source, &not_found_v2),
                    // Each earlier opt-in keeps its prior shape.
                    (v1_only, &not_found_v1),
                    (no_taskkill, &tree_cleanup),
                    (origin_only, &timeout),
                    (none, &exact),
                ],
            ),
            (
                killed(
                    false,
                    LeaderWait::Reaped,
                    Some(TaskkillFailure::NonzeroExit(NonZeroI32::new(128))),
                ),
                vec![(all, &unclassified_v2), (v1_only, &not_found_v1)],
            ),
            (
                killed(
                    false,
                    LeaderWait::Reaped,
                    Some(TaskkillFailure::OutputError),
                ),
                vec![(all, &output_error), (v1_only, &output_error)],
            ),
            // Unix, or a Windows tree stop without a result: the leg alone.
            (
                killed(false, LeaderWait::Reaped, None),
                vec![(all, &tree_cleanup)],
            ),
        ];
        for (reported, cases) in fences {
            let state = timeout_fenced_stream_state(reported).await;
            for (opt_ins, expected) in cases {
                let [origin, cleanup, taskkill, root_report, phase, source, darwin] = opt_ins;
                assert_eq!(
                    authorized_stream_rejection(
                        &state,
                        stream_lifecycle::STOP_UNCONFIRMED.into(),
                        origin,
                        cleanup,
                        taskkill,
                        root_report,
                        phase,
                        source,
                        darwin,
                        false,
                        false,
                        false,
                        false,
                    )
                    .0,
                    *expected,
                    "{reported:?} {opt_ins:?}"
                );
            }
        }
        // A combined leg never records its taskkill report.
        for (leader, failure) in [
            (LeaderWait::TimedOut, "tree_and_leader_wait_timed_out"),
            (LeaderWait::Failed, "tree_and_leader_wait_failed"),
        ] {
            let state = timeout_fenced_stream_state(killed(
                false,
                leader,
                Some(TaskkillFailure::RequestedPidNotFound),
            ))
            .await;
            assert_eq!(
                authorized_stream_rejection(
                    &state,
                    stream_lifecycle::STOP_UNCONFIRMED.into(),
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    false,
                    false,
                    false,
                    false,
                )
                .0,
                with_cleanup(failure),
                "{leader:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_cancel_wait_fence_carries_owner_phase_only_when_opted_in() {
        use serde_json::{json, Value};
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-owner-phase-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let timed_out = json!({
            "message": stream_lifecycle::STOP_UNCONFIRMED,
            "streamFence": { "version": 1, "origin": "cancel_wait_timeout" },
        });
        let mut with_phase = timed_out.clone();
        with_phase["streamFenceCancelWaitOwnerPhase"] =
            json!({ "version": 1, "phase": "owner_pending" });
        let yes = || Some(json!(true));
        // [origin opt-in, owner phase opt-in, every other fence opt-in, expected]
        let cases: Vec<(Option<Value>, Option<Value>, Option<Value>, &Value)> = vec![
            (yes(), yes(), None, &with_phase),
            // Independent of the cleanup, taskkill and root report opt-ins,
            // none of which adds anything beside this origin.
            (yes(), yes(), yes(), &with_phase),
            // An older frontend keeps exactly the origin receipt.
            (yes(), None, None, &timed_out),
            (yes(), None, yes(), &timed_out),
            (yes(), Some(json!(false)), yes(), &timed_out),
            (yes(), Some(json!("true")), None, &timed_out),
            (yes(), Some(json!(1)), None, &timed_out),
            (yes(), Some(json!({ "value": true })), None, &timed_out),
            (yes(), Some(Value::Null), None, &timed_out),
            // Without the origin opt-in, the exact string.
            (None, yes(), yes(), &exact),
            (Some(json!(false)), yes(), None, &exact),
            (None, None, None, &exact),
        ];
        let state = tauri::async_runtime::block_on(cancel_wait_fenced_stream_state());
        let (port, approvals) = approve_authorizations(cases.len());
        let app = mock_builder()
            .manage(state)
            .invoke_handler(with_authorized_stream_dispatch(|_| false))
            .build(app_context())
            .unwrap();
        let page =
            tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
            .build()
            .unwrap();
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        for (index, (origin_opt_in, phase_opt_in, others, expected)) in cases.iter().enumerate() {
            let authorization = format!("{:064x}", 0xca00 + index);
            let label = format!("{origin_opt_in:?} {phase_opt_in:?} {others:?}");
            let mut body = json!({
                "authorizationId": authorization,
                "message": { "type": "command", "commandId": authorization, "command": command },
                "onEvent": "__CHANNEL__:1",
            });
            if let Some(value) = origin_opt_in {
                body["includeStreamFenceOrigin"] = value.clone();
            }
            if let Some(value) = phase_opt_in {
                body["includeStreamFenceCancelWaitOwnerPhase"] = value.clone();
            }
            if let Some(value) = others {
                for key in [
                    "includeStreamFenceCleanup",
                    "includeStreamFenceWindowsTaskkill",
                    "includeStreamFenceWindowsTaskkillRootReport",
                ] {
                    body[key] = value.clone();
                }
            }
            let response = get_ipc_response(
                &window,
                tauri::webview::InvokeRequest {
                    cmd: AUTHORIZED_STREAM_COMMAND.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: "https://hackerai.co/".parse().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ());
            // Redeemed once, then fenced with the exact original message; only
            // a literal `true` beside the origin opt-in adds the phase.
            assert_eq!(response, Err((*expected).clone()), "{label}");
        }
        assert_eq!(approvals.load(Ordering::SeqCst), cases.len());
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    async fn process_error_fenced_stream_state(
        source: stream_lifecycle::ProcessErrorSource,
    ) -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state
            .launch(state.admit(), "process-error", cmd)
            .await
            .unwrap()
        {
            stream_lifecycle::Launch::Started(owned) => owned.release_process_error(source).await,
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    #[cfg(unix)]
    async fn unproven_launch_fenced_stream_state(
        may_have_run: bool,
        cleaned_up: bool,
        resume_count: Option<stream_lifecycle::UnexpectedResumeCount>,
    ) -> StreamCommandState {
        let gate: &'static update_safety::UpdateGate =
            Box::leak(Box::new(update_safety::UpdateGate::default()));
        let state =
            StreamCommandState::new(stream_lifecycle::StreamLifecycle::with_update_gate(gate));
        let cmd = platform::build_command("exit 0", None, None);
        match state
            .launch(state.admit(), "unproven-launch", cmd)
            .await
            .unwrap()
        {
            stream_lifecycle::Launch::Started(owned) => {
                owned
                    .release_unproven_launch(may_have_run, cleaned_up, resume_count)
                    .await
            }
            stream_lifecycle::Launch::Canceled => panic!("the owner must launch"),
        }
        assert!(gate.install().is_err(), "the fence also blocks updates");
        state
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_unproven_launch_fence_carries_its_path_only_when_opted_in() {
        use crate::stream_lifecycle::ProcessErrorSource;
        use crate::stream_lifecycle::UnexpectedResumeCount::{Multiple, Zero};
        use serde_json::{json, Value};
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-unproven-launch-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let process_error = json!({
            "message": stream_lifecycle::STOP_UNCONFIRMED,
            "streamFence": { "version": 1, "origin": "owner_process_error" },
        });
        let mut with_source = process_error.clone();
        with_source["streamFenceProcessErrorSource"] =
            json!({ "version": 1, "source": "unproven_launch" });
        let yes = || Some(json!(true));
        // [shell may have run, its cleanup confirmed, recorded resume count,
        // wire path, wire resume count when it has a v2 receipt]
        for (round, (may_have_run, cleaned_up, resume_count, wire, wire_count)) in [
            // Never provable, whatever its cleanup confirmed. One recorded
            // without a resume count keeps v1 whatever the opt-ins.
            (true, true, None, "unexpected_resume", None),
            (true, false, None, "unexpected_resume", None),
            (true, true, Some(Zero), "unexpected_resume", Some("zero")),
            (
                true,
                false,
                Some(Multiple),
                "unexpected_resume",
                Some("multiple"),
            ),
            // A resume count never joins another path.
            (false, false, None, "cleanup_unconfirmed", None),
            (false, false, Some(Multiple), "cleanup_unconfirmed", None),
        ]
        .into_iter()
        .enumerate()
        {
            let mut with_path = with_source.clone();
            with_path["streamFenceUnprovenLaunch"] = json!({ "version": 1, "path": wire });
            let with_count = match wire_count {
                Some(count) => {
                    let mut with_count = with_source.clone();
                    with_count["streamFenceUnprovenLaunch"] =
                        json!({ "version": 2, "path": wire, "resumeCount": count });
                    with_count
                }
                None => with_path.clone(),
            };
            // [origin, source, path opt-in, resume count opt-in, every other
            // fence opt-in, expected]
            type Case<'a> = (
                Option<Value>,
                Option<Value>,
                Option<Value>,
                Option<Value>,
                Option<Value>,
                &'a Value,
            );
            let cases: Vec<Case> = vec![
                (yes(), yes(), yes(), None, None, &with_path),
                // Independent of every other fence opt-in.
                (yes(), yes(), yes(), None, yes(), &with_path),
                // Only literal `true` beside all three upgrades to v2.
                (yes(), yes(), yes(), yes(), None, &with_count),
                (yes(), yes(), yes(), yes(), yes(), &with_count),
                (yes(), yes(), yes(), Some(json!(false)), yes(), &with_path),
                (yes(), yes(), yes(), Some(json!("true")), None, &with_path),
                (yes(), yes(), yes(), Some(json!(1)), None, &with_path),
                (yes(), yes(), yes(), Some(Value::Null), None, &with_path),
                // An older frontend keeps exactly the source receipt.
                (yes(), yes(), None, None, None, &with_source),
                (yes(), yes(), None, None, yes(), &with_source),
                (yes(), yes(), Some(json!(false)), None, yes(), &with_source),
                (yes(), yes(), Some(json!("true")), None, None, &with_source),
                (yes(), yes(), Some(json!(1)), None, None, &with_source),
                (
                    yes(),
                    yes(),
                    Some(json!({ "value": true })),
                    None,
                    None,
                    &with_source,
                ),
                (yes(), yes(), Some(Value::Null), None, None, &with_source),
                // The resume count opt-in alone never adds a path.
                (yes(), yes(), None, yes(), yes(), &with_source),
                (yes(), yes(), Some(json!(false)), yes(), None, &with_source),
                // Only beside the source it explains.
                (yes(), None, yes(), None, yes(), &process_error),
                (yes(), None, yes(), yes(), yes(), &process_error),
                (
                    yes(),
                    Some(json!("true")),
                    yes(),
                    None,
                    None,
                    &process_error,
                ),
                // Without the origin opt-in, the exact string.
                (None, yes(), yes(), None, yes(), &exact),
                (None, yes(), yes(), yes(), yes(), &exact),
                (Some(json!(false)), yes(), yes(), None, None, &exact),
            ];
            let state = tauri::async_runtime::block_on(unproven_launch_fenced_stream_state(
                may_have_run,
                cleaned_up,
                resume_count,
            ));
            let (port, approvals) = approve_authorizations(cases.len());
            let app = mock_builder()
                .manage(state)
                .invoke_handler(with_authorized_stream_dispatch(|_| false))
                .build(app_context())
                .unwrap();
            let page =
                tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
                .build()
                .unwrap();
            let command = format!("printf 'ran\\n' >> '{}'", marker.display());
            for (
                index,
                (origin_opt_in, source_opt_in, path_opt_in, count_opt_in, others, expected),
            ) in cases.iter().enumerate()
            {
                let authorization = format!("{:064x}", 0xe1_0000 + 0x100 * round + index);
                let label = format!(
                    "{wire} {may_have_run} {cleaned_up} {resume_count:?} {origin_opt_in:?} \
                     {source_opt_in:?} {path_opt_in:?} {count_opt_in:?} {others:?}"
                );
                let mut body = json!({
                    "authorizationId": authorization,
                    "message": { "type": "command", "commandId": authorization, "command": command },
                    "onEvent": "__CHANNEL__:1",
                });
                if let Some(value) = origin_opt_in {
                    body["includeStreamFenceOrigin"] = value.clone();
                }
                if let Some(value) = source_opt_in {
                    body["includeStreamFenceProcessErrorSource"] = value.clone();
                }
                if let Some(value) = path_opt_in {
                    body["includeStreamFenceUnprovenLaunch"] = value.clone();
                }
                if let Some(value) = count_opt_in {
                    body["includeStreamFenceResumeCount"] = value.clone();
                }
                if let Some(value) = others {
                    for key in [
                        "includeStreamFenceCleanup",
                        "includeStreamFenceWindowsTaskkill",
                        "includeStreamFenceWindowsTaskkillRootReport",
                        "includeStreamFenceCancelWaitOwnerPhase",
                        "includeStreamFenceStopRequestSource",
                        "includeStreamFenceDarwinStop",
                        "includeStreamFenceWindowsLeaderWait",
                    ] {
                        body[key] = value.clone();
                    }
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: AUTHORIZED_STREAM_COMMAND.into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ());
                // Redeemed once, then fenced with the exact original message;
                // only a literal `true` beside the source opt-in adds the path.
                assert_eq!(response, Err((*expected).clone()), "{label}");
            }
            assert_eq!(approvals.load(Ordering::SeqCst), cases.len());
            // Every other rejection stays an exact string, even with every
            // opt-in.
            let state = tauri::async_runtime::block_on(unproven_launch_fenced_stream_state(
                may_have_run,
                cleaned_up,
                resume_count,
            ));
            assert_eq!(
                authorized_stream_rejection(
                    &state,
                    stream_lifecycle::PRIOR_CLEANUP_UNRESOLVED.into(),
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                )
                .0,
                json!(stream_lifecycle::PRIOR_CLEANUP_UNRESOLVED),
                "{wire}"
            );
        }
        // Another process error source, or one recorded without a path as
        // before, never carries one, even with every opt-in.
        for (source, wire) in [
            (
                ProcessErrorSource::ProcessErrorCleanup,
                "process_error_cleanup",
            ),
            (ProcessErrorSource::UnprovenLaunch, "unproven_launch"),
        ] {
            let state = tauri::async_runtime::block_on(process_error_fenced_stream_state(source));
            let mut expected = process_error.clone();
            expected["streamFenceProcessErrorSource"] = json!({ "version": 1, "source": wire });
            assert_eq!(
                authorized_stream_rejection(
                    &state,
                    stream_lifecycle::STOP_UNCONFIRMED.into(),
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                    true,
                )
                .0,
                expected,
                "{wire}"
            );
        }
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_process_error_fence_carries_its_source_only_when_opted_in() {
        use crate::stream_lifecycle::ProcessErrorSource;
        use serde_json::{json, Value};
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-process-error-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let process_error = json!({
            "message": stream_lifecycle::STOP_UNCONFIRMED,
            "streamFence": { "version": 1, "origin": "owner_process_error" },
        });
        let yes = || Some(json!(true));
        for (round, (source, wire)) in [
            (ProcessErrorSource::UnprovenLaunch, "unproven_launch"),
            (
                ProcessErrorSource::ProcessErrorCleanup,
                "process_error_cleanup",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let mut with_source = process_error.clone();
            with_source["streamFenceProcessErrorSource"] = json!({ "version": 1, "source": wire });
            // [origin opt-in, source opt-in, every other fence opt-in, expected]
            let cases: Vec<(Option<Value>, Option<Value>, Option<Value>, &Value)> = vec![
                (yes(), yes(), None, &with_source),
                // Independent of every other fence opt-in, none of which adds
                // anything beside this origin.
                (yes(), yes(), yes(), &with_source),
                // An older frontend keeps exactly the origin receipt.
                (yes(), None, None, &process_error),
                (yes(), None, yes(), &process_error),
                (yes(), Some(json!(false)), yes(), &process_error),
                (yes(), Some(json!("true")), None, &process_error),
                (yes(), Some(json!(1)), None, &process_error),
                (yes(), Some(json!({ "value": true })), None, &process_error),
                (yes(), Some(Value::Null), None, &process_error),
                // Without the origin opt-in, the exact string.
                (None, yes(), yes(), &exact),
                (Some(json!("true")), yes(), None, &exact),
            ];
            let state = tauri::async_runtime::block_on(process_error_fenced_stream_state(source));
            let (port, approvals) = approve_authorizations(cases.len());
            let app = mock_builder()
                .manage(state)
                .invoke_handler(with_authorized_stream_dispatch(|_| false))
                .build(app_context())
                .unwrap();
            let page =
                tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
                .build()
                .unwrap();
            let command = format!("printf 'ran\\n' >> '{}'", marker.display());
            for (index, (origin_opt_in, source_opt_in, others, expected)) in
                cases.iter().enumerate()
            {
                let authorization = format!("{:064x}", 0xfe00 + 0x100 * round + index);
                let label = format!("{wire} {origin_opt_in:?} {source_opt_in:?} {others:?}");
                let mut body = json!({
                    "authorizationId": authorization,
                    "message": { "type": "command", "commandId": authorization, "command": command },
                    "onEvent": "__CHANNEL__:1",
                });
                if let Some(value) = origin_opt_in {
                    body["includeStreamFenceOrigin"] = value.clone();
                }
                if let Some(value) = source_opt_in {
                    body["includeStreamFenceProcessErrorSource"] = value.clone();
                }
                if let Some(value) = others {
                    for key in [
                        "includeStreamFenceCleanup",
                        "includeStreamFenceWindowsTaskkill",
                        "includeStreamFenceWindowsTaskkillRootReport",
                        "includeStreamFenceCancelWaitOwnerPhase",
                        "includeStreamFenceStopRequestSource",
                        "includeStreamFenceDarwinStop",
                        "includeStreamFenceWindowsLeaderWait",
                        "includeStreamFenceUnprovenLaunch",
                        "includeStreamFenceResumeCount",
                    ] {
                        body[key] = value.clone();
                    }
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: AUTHORIZED_STREAM_COMMAND.into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ());
                // Redeemed once, then fenced with the exact original message;
                // only a literal `true` beside the origin opt-in adds the source.
                assert_eq!(response, Err((*expected).clone()), "{label}");
            }
            assert_eq!(approvals.load(Ordering::SeqCst), cases.len());
        }
        // Another origin never carries one, even with every opt-in.
        let state = tauri::async_runtime::block_on(cancel_wait_fenced_stream_state());
        assert_eq!(
            authorized_stream_rejection(
                &state,
                stream_lifecycle::STOP_UNCONFIRMED.into(),
                true,
                true,
                true,
                true,
                false,
                true,
                true,
                true,
                true,
                true,
                true,
            )
            .0,
            json!({
                "message": stream_lifecycle::STOP_UNCONFIRMED,
                "streamFence": { "version": 1, "origin": "cancel_wait_timeout" },
            })
        );
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_not_found_fence_carries_its_first_stop_source_only_when_opted_in()
    {
        use crate::platform::TaskkillFailure;
        use crate::stream_lifecycle::{CleanupFailure, StopRequestSource};
        use serde_json::{json, Value};
        use std::num::NonZeroI32;
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-stop-source-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let with_origin = |origin: &str| {
            json!({
                "message": stream_lifecycle::STOP_UNCONFIRMED,
                "streamFence": { "version": 1, "origin": origin },
            })
        };
        let missing = with_origin("owner_outcome_missing");
        let stopped = with_origin("owner_stop_requested");
        let with_cleanup = |failure: &str| {
            let mut rejection = stopped.clone();
            rejection["streamFenceCleanup"] = json!({ "version": 1, "failure": failure });
            rejection
        };
        let tree_cleanup = with_cleanup("tree_unconfirmed");
        let with_receipt = |receipt: Value| {
            let mut rejection = tree_cleanup.clone();
            rejection["streamFenceWindowsTaskkill"] = receipt;
            rejection
        };
        let not_found_v1 =
            with_receipt(json!({ "version": 1, "outcome": "nonzero_exit", "exitCode": 128 }));
        let report = |code: i32, class: &str| {
            with_receipt(json!({
                "version": 2,
                "outcome": "nonzero_exit",
                "exitCode": code,
                "rootReport": class,
            }))
        };
        let sourced = |rejection: &Value| {
            let mut rejection = rejection.clone();
            rejection["streamFenceStopRequestSource"] =
                json!({ "version": 1, "source": "application_exit" });
            rejection
        };
        let not_found_v2 = report(128, "requested_pid_not_found");
        let with_source = sourced(&not_found_v2);
        let unclassified = report(128, "unclassified");
        let unclassified_with_source = sourced(&unclassified);
        let unclassified_255 = report(255, "unclassified");
        let leader_cleanup = with_cleanup("tree_and_leader_wait_failed");
        let yes = || Some(json!(true));
        // [origin, cleanup, taskkill, root report] literal `true` opt-ins.
        let existing = [
            "includeStreamFenceOrigin",
            "includeStreamFenceCleanup",
            "includeStreamFenceWindowsTaskkill",
            "includeStreamFenceWindowsTaskkillRootReport",
        ];
        let all = [true; 4];
        type Case<'a> = ([bool; 4], Option<Value>, &'a Value);
        let fences: Vec<(_, Vec<Case>)> = vec![
            (
                Some((
                    CleanupFailure::TreeUnconfirmed,
                    Some(TaskkillFailure::RequestedPidNotFound),
                )),
                vec![
                    (all, yes(), &with_source),
                    // An older frontend, or any value but literal `true`,
                    // keeps exactly the v2 receipt.
                    (all, None, &not_found_v2),
                    (all, Some(json!(false)), &not_found_v2),
                    (all, Some(json!("true")), &not_found_v2),
                    (all, Some(json!(1)), &not_found_v2),
                    (all, Some(json!({ "value": true })), &not_found_v2),
                    (all, Some(Value::Null), &not_found_v2),
                    // It rides only the v2 receipt: without any earlier
                    // opt-in, that opt-in's prior shape is unchanged.
                    ([true, true, true, false], yes(), &not_found_v1),
                    ([true, true, false, true], yes(), &tree_cleanup),
                    ([true, false, true, true], yes(), &stopped),
                    ([false, true, true, true], yes(), &exact),
                ],
            ),
            // The same not-found exit code with an unclassified report: the
            // same five literal opt-ins, otherwise every prior shape.
            (
                Some((
                    CleanupFailure::TreeUnconfirmed,
                    Some(TaskkillFailure::NonzeroExit(NonZeroI32::new(128))),
                )),
                vec![
                    (all, yes(), &unclassified_with_source),
                    (all, None, &unclassified),
                    (all, Some(json!("true")), &unclassified),
                    (all, Some(Value::Null), &unclassified),
                    ([true, true, true, false], yes(), &not_found_v1),
                    ([true, true, false, true], yes(), &tree_cleanup),
                    ([true, false, true, true], yes(), &stopped),
                    ([false, true, true, true], yes(), &exact),
                ],
            ),
            // Recorded with every stop, yet never beside any other exit code,
            // a not-found report beside another leg (never recorded) or any
            // other origin.
            (
                Some((
                    CleanupFailure::TreeUnconfirmed,
                    Some(TaskkillFailure::NonzeroExit(NonZeroI32::new(255))),
                )),
                vec![(all, yes(), &unclassified_255)],
            ),
            (
                Some((
                    CleanupFailure::TreeAndLeaderWaitFailed,
                    Some(TaskkillFailure::RequestedPidNotFound),
                )),
                vec![(all, yes(), &leader_cleanup)],
            ),
            (None, vec![(all, yes(), &missing)]),
        ];
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        let mut next_authorization = 0x50_0000u32;
        for (stop_failure, cases) in fences {
            let state = tauri::async_runtime::block_on(fenced_stream_state(
                stop_failure,
                StopRequestSource::ApplicationExit,
            ));
            let count = cases.len();
            let (port, approvals) = approve_authorizations(count);
            let app = mock_builder()
                .manage(state)
                .invoke_handler(with_authorized_stream_dispatch(|_| false))
                .build(app_context())
                .unwrap();
            let page =
                tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
                .build()
                .unwrap();
            for (opt_ins, source_opt_in, expected) in cases {
                next_authorization += 1;
                let authorization = format!("{next_authorization:064x}");
                let label = format!("{stop_failure:?} {opt_ins:?} {source_opt_in:?}");
                // A Windows frontend also sends the owner phase opt-in, which
                // adds nothing beside a stop origin.
                let mut body = json!({
                    "authorizationId": authorization,
                    "message": { "type": "command", "commandId": authorization, "command": command },
                    "onEvent": "__CHANNEL__:1",
                    "includeStreamFenceCancelWaitOwnerPhase": true,
                });
                for (key, opted_in) in existing.iter().zip(opt_ins) {
                    if opted_in {
                        body[*key] = json!(true);
                    }
                }
                if let Some(value) = source_opt_in {
                    body["includeStreamFenceStopRequestSource"] = value;
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: AUTHORIZED_STREAM_COMMAND.into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ());
                // Redeemed once, then fenced with the exact original message;
                // only a fifth literal `true` beside the four earlier ones adds
                // the first source, and only beside its not-found exit's report.
                assert_eq!(response, Err(expected.clone()), "{label}");
            }
            assert_eq!(approvals.load(Ordering::SeqCst), count);
        }
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_stream_command_darwin_stop_fence_carries_its_source_and_probe_only_when_opted_in()
    {
        use crate::platform::{GroupProbe, TaskkillFailure, TreeStopFailure};
        use crate::stream_lifecycle::{CleanupFailure, StopRequestSource};
        use serde_json::{json, Value};
        use std::sync::atomic::Ordering;
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("fence-darwin-stop-ipc");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let exact = json!(stream_lifecycle::STOP_UNCONFIRMED);
        let stopped = json!({
            "message": stream_lifecycle::STOP_UNCONFIRMED,
            "streamFence": { "version": 1, "origin": "owner_stop_requested" },
        });
        let with_cleanup = |failure: &str| {
            let mut rejection = stopped.clone();
            rejection["streamFenceCleanup"] = json!({ "version": 1, "failure": failure });
            rejection
        };
        let tree_cleanup = with_cleanup("tree_unconfirmed");
        let mut darwin_stop = tree_cleanup.clone();
        darwin_stop["streamFenceDarwinStop"] = json!({
            "version": 1,
            "source": "cancel_ipc",
            "groupProbe": "probe_denied",
        });
        // Only macOS reports it; every other Unix keeps the prior shape.
        let probed = if cfg!(target_os = "macos") {
            &darwin_stop
        } else {
            &tree_cleanup
        };
        let combined = with_cleanup("tree_and_leader_wait_timed_out");
        let mut taskkill = tree_cleanup.clone();
        taskkill["streamFenceWindowsTaskkill"] = json!({ "version": 1, "outcome": "output_error" });
        let yes = || Some(json!(true));
        let denied = Some(TreeStopFailure::GroupProbe(GroupProbe::ProbeDenied));
        // [origin, cleanup] literal `true` opt-ins, Darwin stop opt-in, expected.
        type Case<'a> = ([bool; 2], Option<Value>, &'a Value);
        let fences: Vec<(CleanupFailure, Option<TreeStopFailure>, Vec<Case>)> = vec![
            (
                CleanupFailure::TreeUnconfirmed,
                denied,
                vec![
                    ([true, true], yes(), probed),
                    // An older frontend, or any value but literal `true`,
                    // keeps exactly the cleanup receipt.
                    ([true, true], None, &tree_cleanup),
                    ([true, true], Some(json!(false)), &tree_cleanup),
                    ([true, true], Some(json!("true")), &tree_cleanup),
                    ([true, true], Some(json!(1)), &tree_cleanup),
                    ([true, true], Some(json!({ "value": true })), &tree_cleanup),
                    ([true, true], Some(Value::Null), &tree_cleanup),
                    // It rides only the cleanup receipt and its origin.
                    ([true, false], yes(), &stopped),
                    ([false, true], yes(), &exact),
                ],
            ),
            // A combined leg never records its probe.
            (
                CleanupFailure::TreeAndLeaderWaitTimedOut,
                denied,
                vec![([true, true], yes(), &combined)],
            ),
            // Windows' taskkill failure keeps its own receipt, never this one.
            (
                CleanupFailure::TreeUnconfirmed,
                Some(TreeStopFailure::Taskkill(TaskkillFailure::OutputError)),
                vec![([true, true], yes(), &taskkill)],
            ),
        ];
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        let mut next_authorization = 0xda_0000u32;
        for (failure, tree, cases) in fences {
            let state = tauri::async_runtime::block_on(probed_stream_state(
                failure,
                tree,
                StopRequestSource::CancelIpc,
            ));
            let count = cases.len();
            let (port, approvals) = approve_authorizations(count);
            let app = mock_builder()
                .manage(state)
                .invoke_handler(with_authorized_stream_dispatch(|_| false))
                .build(app_context())
                .unwrap();
            let page =
                tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
            let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
                .build()
                .unwrap();
            for ([origin, cleanup], darwin_opt_in, expected) in cases {
                next_authorization += 1;
                let authorization = format!("{next_authorization:064x}");
                let label = format!("{failure:?} {tree:?} {origin} {cleanup} {darwin_opt_in:?}");
                // A Darwin frontend also sends both Windows taskkill opt-ins.
                let mut body = json!({
                    "authorizationId": authorization,
                    "message": { "type": "command", "commandId": authorization, "command": command },
                    "onEvent": "__CHANNEL__:1",
                    "includeStreamFenceWindowsTaskkill": true,
                    "includeStreamFenceWindowsTaskkillRootReport": true,
                });
                if origin {
                    body["includeStreamFenceOrigin"] = json!(true);
                }
                if cleanup {
                    body["includeStreamFenceCleanup"] = json!(true);
                }
                if let Some(value) = darwin_opt_in {
                    body["includeStreamFenceDarwinStop"] = value;
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: AUTHORIZED_STREAM_COMMAND.into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .map(|_| ());
                // Redeemed once, then fenced with the exact original message.
                assert_eq!(response, Err(expected.clone()), "{label}");
            }
            assert_eq!(approvals.load(Ordering::SeqCst), count);
        }
        std::thread::sleep(Duration::from_millis(200));
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[cfg(unix)]
    type Recorded = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

    #[cfg(unix)]
    fn recording_channel() -> (tauri::ipc::Channel<StreamEvent>, Recorded) {
        let recorded = Recorded::default();
        let sink = recorded.clone();
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                sink.lock().unwrap().push(json);
            }
            Ok(())
        });
        (channel, recorded)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn authorized_stream_rejection_adds_receipts_only_to_the_opted_in_fence_rejection() {
        let scratch = unique_test_dir("fence-origin");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        // `execute_stream_command`, then the authorized dispatch's rejection,
        // without either opt-in and with both.
        let run = |state: StreamCommandState,
                   admission: stream_lifecycle::Admission,
                   command_id: &'static str,
                   stdin: Option<(&'static str, &'static str)>| {
            let command = command.clone();
            async move {
                let (events, output) = recording_channel();
                let result = execute_stream_command(
                    &state,
                    admission,
                    command_id.into(),
                    command,
                    None,
                    None,
                    stdin.map(|(input, _)| input.to_string()),
                    stdin.map(|(_, encoding)| encoding.to_string()),
                    Some(30_000),
                    events,
                )
                .await;
                let rejections = result.clone().err().map(|error| {
                    [false, true].map(|opted_in| {
                        authorized_stream_rejection(
                            &state,
                            error.clone(),
                            opted_in,
                            opted_in,
                            opted_in,
                            opted_in,
                            opted_in,
                            opted_in,
                            opted_in,
                            false,
                            false,
                            false,
                            false,
                        )
                        .0
                    })
                });
                let output = output.lock().unwrap().clone();
                (result, rejections, output)
            }
        };
        let exact = |message: &str| [serde_json::json!(message), serde_json::json!(message)];

        // An unfenced command runs normally.
        let open = StreamCommandState::default();
        let (result, rejections, output) = run(open.clone(), open.admit(), "open", None).await;
        assert_eq!((result, rejections), (Ok(()), None));
        assert_eq!(
            output.last().map(String::as_str),
            Some(r#"{"type":"exit","exitCode":0}"#)
        );
        fs::remove_file(&marker).unwrap();
        // Without a recorded origin, even the fence text stays an exact string.
        assert_eq!(
            authorized_stream_rejection(
                &open,
                stream_lifecycle::STOP_UNCONFIRMED.into(),
                true,
                true,
                true,
                true,
                true,
                true,
                true,
                false,
                false,
                false,
                false,
            )
            .0,
            serde_json::json!(stream_lifecycle::STOP_UNCONFIRMED)
        );

        for (stop_failure, fence_receipts) in [
            (
                None,
                serde_json::json!({
                    "message": stream_lifecycle::STOP_UNCONFIRMED,
                    "streamFence": { "version": 1, "origin": "owner_outcome_missing" },
                }),
            ),
            (
                Some((stream_lifecycle::CleanupFailure::LeaderWaitTimedOut, None)),
                serde_json::json!({
                    "message": stream_lifecycle::STOP_UNCONFIRMED,
                    "streamFence": { "version": 1, "origin": "owner_stop_requested" },
                    "streamFenceCleanup": { "version": 1, "failure": "leader_wait_timed_out" },
                }),
            ),
            (
                Some((
                    stream_lifecycle::CleanupFailure::TreeUnconfirmed,
                    Some(platform::TaskkillFailure::OutputError),
                )),
                serde_json::json!({
                    "message": stream_lifecycle::STOP_UNCONFIRMED,
                    "streamFence": { "version": 1, "origin": "owner_stop_requested" },
                    "streamFenceCleanup": { "version": 1, "failure": "tree_unconfirmed" },
                    "streamFenceWindowsTaskkill": { "version": 1, "outcome": "output_error" },
                }),
            ),
            (
                Some((
                    stream_lifecycle::CleanupFailure::TreeUnconfirmed,
                    Some(platform::TaskkillFailure::RequestedPidNotFound),
                )),
                serde_json::json!({
                    "message": stream_lifecycle::STOP_UNCONFIRMED,
                    "streamFence": { "version": 1, "origin": "owner_stop_requested" },
                    "streamFenceCleanup": { "version": 1, "failure": "tree_unconfirmed" },
                    "streamFenceWindowsTaskkill": {
                        "version": 2,
                        "outcome": "nonzero_exit",
                        "exitCode": 128,
                        "rootReport": "requested_pid_not_found",
                    },
                    "streamFenceStopRequestSource": {
                        "version": 1,
                        "source": "document_invalidation",
                    },
                }),
            ),
        ] {
            let fenced = fenced_stream_state(
                stop_failure,
                stream_lifecycle::StopRequestSource::DocumentInvalidation,
            )
            .await;
            // The exact fence rejection: an exact string without the opt-ins,
            // and the same public message beside the closed receipts with them.
            let (result, rejections, output) =
                run(fenced.clone(), fenced.admit(), "fenced", None).await;
            assert_eq!(result, Err(stream_lifecycle::STOP_UNCONFIRMED.to_string()));
            assert_eq!(
                rejections,
                Some([
                    serde_json::json!(stream_lifecycle::STOP_UNCONFIRMED),
                    fence_receipts,
                ])
            );
            assert!(output.is_empty());

            // Earlier admission denials keep priority and stay exact strings.
            let stale = fenced.admit();
            fenced.invalidate();
            let (result, rejections, output) = run(fenced.clone(), stale, "stale", None).await;
            assert_eq!(result, Err(stream_lifecycle::PAGE_REPLACED.to_string()));
            assert_eq!(rejections, Some(exact(stream_lifecycle::PAGE_REPLACED)));
            assert!(output.is_empty());
            assert!(fenced.cancel("tombstoned").await);
            let (result, rejections, output) =
                run(fenced.clone(), fenced.admit(), "tombstoned", None).await;
            assert_eq!((result, rejections), (Ok(()), None));
            assert_eq!(output, [r#"{"type":"exit","exitCode":130}"#]);
            // An admission error before launch stays an exact string as well.
            let (result, rejections, _) = run(
                fenced.clone(),
                fenced.admit(),
                "bad-stdin",
                Some(("a", "base64")),
            )
            .await;
            assert_eq!(result, Err("Invalid command stdin encoding".to_string()));
            assert_eq!(rejections, Some(exact("Invalid command stdin encoding")));
        }

        // No fenced invocation spawned anything.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!marker.exists(), "a fenced command ran");
        let _ = fs::remove_dir_all(&scratch);
    }

    #[test]
    fn keep_awake_setting_is_reachable_only_from_the_trusted_page_and_persists() {
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};

        let scratch = unique_test_dir("keep-awake-setting");
        let page = |url: &str| {
            let app = mock_builder()
                .manage(keep_awake::KeepAwake::start_for_test(scratch.clone()))
                .invoke_handler(tauri::generate_handler![
                    keep_awake::get_keep_awake_enabled,
                    keep_awake::set_keep_awake_enabled
                ])
                .build(app_context())
                .unwrap();
            let window = tauri::WebviewWindowBuilder::new(
                &app,
                "main",
                tauri::WebviewUrl::External(url.parse().unwrap()),
            )
            .build()
            .unwrap();
            (app, window)
        };
        let invoke = |window: &tauri::WebviewWindow<_>, cmd: &str, body: serde_json::Value| {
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
            .map(|response| response.deserialize::<serde_json::Value>().unwrap())
        };

        let (_untrusted_app, untrusted) = page("https://untrusted.invalid/");
        let rejected = invoke(
            &untrusted,
            "set_keep_awake_enabled",
            serde_json::json!({ "enabled": false }),
        );
        assert!(rejected.is_err(), "an untrusted page changed the setting");
        assert!(
            !scratch.join("keep-awake.json").exists(),
            "an untrusted page saved a preference"
        );

        let (_trusted_app, trusted) = page("https://hackerai.co/");
        assert_eq!(
            invoke(&trusted, "get_keep_awake_enabled", serde_json::json!({})),
            Ok(serde_json::json!(true))
        );
        assert_eq!(
            invoke(
                &trusted,
                "set_keep_awake_enabled",
                serde_json::json!({ "enabled": false })
            ),
            Ok(serde_json::json!(false))
        );
        assert_eq!(
            invoke(&trusted, "get_keep_awake_enabled", serde_json::json!({})),
            Ok(serde_json::json!(false))
        );
        // The next launch starts from the saved choice.
        assert!(!keep_awake::KeepAwake::start_for_test(scratch.clone()).enabled());
        let _ = fs::remove_dir_all(&scratch);
    }

    /// Release builds compile only `capabilities/*.json`; debug builds add
    /// `capabilities/development` (see build.rs).
    #[test]
    fn local_pages_have_the_same_access_as_the_site_but_only_in_debug_builds() {
        let read = |file: &str| -> serde_json::Value {
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("capabilities")
                .join(file);
            serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
        };
        let release = read("default.json");
        let development = read("development/localhost.json");

        assert_eq!(
            release["remote"]["urls"],
            serde_json::json!(["https://hackerai.co/*"])
        );
        assert_eq!(development["permissions"], release["permissions"]);
        assert_eq!(development["windows"], release["windows"]);
    }

    fn unique_test_dir(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "hackerai-desktop-{}-{}",
            label,
            uuid::Uuid::new_v4().simple()
        ))
    }

    #[test]
    fn deep_link_log_label_omits_authentication_query_values() {
        let token = "a".repeat(64);
        let desktop_state = "b".repeat(64);
        let url = url::Url::parse(&format!(
            "hackerai://auth?token={token}&origin=https%3A%2F%2Fhackerai.co&desktop_state={desktop_state}"
        ))
        .expect("valid deep link");

        let label = deep_link_log_label(&url);

        assert_eq!(label, "hackerai://auth");
        assert!(!label.contains(&token));
        assert!(!label.contains(&desktop_state));
        assert!(!label.contains("origin"));
    }

    #[tokio::test]
    async fn file_write_allows_nested_paths_inside_allowed_root() {
        let root = unique_test_dir("allowed-root");
        fs::create_dir_all(&root).expect("create allowed root");
        let target = root.join("src").join("app.ts");
        let body = serde_json::json!({
            "path": target.to_string_lossy().to_string(),
            "content": "updated",
            "allowed_root": root.to_string_lossy().to_string(),
        })
        .to_string();

        let result = handle_file_write(&body).await;

        assert!(result.is_ok(), "{result:?}");
        let content = fs::read_to_string(&target).expect("written file should exist");
        assert_eq!(content, "updated");
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn desktop_file_request_dispatches_write_and_read_over_ipc() {
        let root = unique_test_dir("ipc-round-trip");
        fs::create_dir_all(&root).expect("create root");
        let target = root.join("notes.txt");

        let write_result = dispatch_desktop_file_request(serde_json::json!({
            "type": "file_write",
            "path": target.to_string_lossy().to_string(),
            "content": "written over ipc",
            "allowed_root": root.to_string_lossy().to_string(),
        }))
        .await;
        assert_eq!(
            write_result.expect("IPC write should succeed"),
            serde_json::json!({ "ok": true })
        );

        let read_result = dispatch_desktop_file_request(serde_json::json!({
            "type": "file_read",
            "path": target.to_string_lossy().to_string(),
            "max_full_bytes": 1024,
            "max_result_bytes": 1024,
        }))
        .await
        .expect("IPC read should succeed");
        assert_eq!(read_result["content"], "written over ipc");
        assert_eq!(read_result["path"], target.to_string_lossy().as_ref());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn desktop_file_request_rejects_unknown_operations() {
        let result = dispatch_desktop_file_request(serde_json::json!({
            "type": "file_execute",
            "path": "/tmp/not-used",
        }))
        .await;

        assert_eq!(
            result.expect_err("unknown operation should fail"),
            "Unsupported desktop file request type: file_execute"
        );
    }

    /// The authorized command's rejection as the page receives it.
    fn file_stat_rejection_value(
        error: ObservedFileError,
        opt_in: Option<serde_json::Value>,
    ) -> serde_json::Value {
        authorized_file_rejection(error, &opt_in).0
    }

    #[tokio::test]
    async fn file_stat_metadata_error_kind_rides_only_an_opted_in_rejection() {
        let root = unique_test_dir("stat-error-kind");
        fs::create_dir_all(&root).expect("create root");
        let stat = |path: String| {
            dispatch_desktop_file_request_observed(
                serde_json::json!({ "type": "file_stat", "path": path }),
            )
        };

        // A path the OS rejects outright, on every platform.
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut cases = vec![(
            format!("{}\0nul", root.to_string_lossy()),
            FileStatErrorKind::Other,
            "other",
        )];
        #[cfg(unix)]
        let locked = root.join("locked");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // A file used as a directory; Windows reports this as not found.
            let regular = root.join("regular.txt");
            fs::write(&regular, "x").expect("write file");
            cases.push((
                regular.join("child").to_string_lossy().to_string(),
                FileStatErrorKind::NotADirectory,
                "not_a_directory",
            ));
            fs::create_dir_all(&locked).expect("create locked");
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("lock");
            // Root bypasses directory permissions; that host cannot measure it.
            if fs::metadata(locked.join("inner")).err().map(|e| e.kind())
                == Some(std::io::ErrorKind::PermissionDenied)
            {
                cases.push((
                    locked.join("inner").to_string_lossy().to_string(),
                    FileStatErrorKind::PermissionDenied,
                    "permission_denied",
                ));
            }
        }

        for (path, kind, label) in cases {
            let observed = stat(path.clone()).await.expect_err("metadata error");
            assert_eq!(observed.1, Some(kind), "{label}");
            assert!(observed.0.starts_with("Metadata error: "), "{label}");
            // The plain dispatch keeps the exact same string.
            let plain = dispatch_desktop_file_request(
                serde_json::json!({ "type": "file_stat", "path": path }),
            )
            .await
            .expect_err("metadata error");
            assert_eq!(plain, observed.0, "{label}");
            assert_eq!(
                file_stat_rejection_value(observed.clone(), Some(serde_json::json!(true))),
                serde_json::json!({
                    "message": plain,
                    "fileStatError": { "version": 1, "kind": label },
                }),
            );
            // Only literal `true`; anything else keeps the exact string.
            for opt_in in [
                None,
                Some(serde_json::Value::Null),
                Some(serde_json::json!(false)),
                Some(serde_json::json!("true")),
                Some(serde_json::json!(1)),
                Some(serde_json::json!({ "value": true })),
            ] {
                assert_eq!(
                    file_stat_rejection_value(observed.clone(), opt_in),
                    serde_json::json!(plain),
                    "{label}"
                );
            }
        }

        // NotFound stays the existing successful missing response.
        let missing = root.join("missing").to_string_lossy().to_string();
        assert_eq!(
            stat(missing.clone()).await.expect("missing is a response"),
            serde_json::json!({ "kind": "missing", "path": missing }),
        );
        // Request parse and other operations' errors are never classified.
        let invalid = dispatch_desktop_file_request_observed(
            serde_json::json!({ "type": "file_stat", "path": 7 }),
        )
        .await
        .expect_err("invalid request");
        assert!(invalid.0.starts_with("Invalid JSON: "));
        assert_eq!(invalid.1, None);
        assert_eq!(
            file_stat_rejection_value(invalid.clone(), Some(serde_json::json!(true))),
            serde_json::json!(invalid.0),
        );
        let list = dispatch_desktop_file_request_observed(serde_json::json!({
            "type": "file_list",
            "path": root.join("missing").to_string_lossy().to_string(),
        }))
        .await
        .expect_err("list error");
        assert!(list.0.starts_with("ReadDir error: "));
        assert_eq!(list.1, None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o700));
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn authorized_file_request_opt_in_keeps_authorization_errors_as_strings() {
        use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![authorized_desktop_file_request])
            .build(app_context())
            .unwrap();
        let untrusted_page =
            tauri::WebviewUrl::External("https://untrusted.invalid/".parse().unwrap());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", untrusted_page)
            .build()
            .unwrap();
        for (id, expected) in [
            (
                "invalid".to_string(),
                "Invalid Desktop operation authorization",
            ),
            (
                "a".repeat(64),
                "Desktop origin is not allowed for native authorization",
            ),
        ] {
            for opt_in in [None, Some(serde_json::json!(true))] {
                let mut body = serde_json::json!({
                    "authorizationId": id,
                    "message": { "type": "file_stat", "path": "." },
                });
                if let Some(value) = opt_in.clone() {
                    body["includeFileStatErrorKind"] = value;
                }
                let response = get_ipc_response(
                    &window,
                    tauri::webview::InvokeRequest {
                        cmd: "authorized_desktop_file_request".into(),
                        callback: tauri::ipc::CallbackFn(0),
                        error: tauri::ipc::CallbackFn(1),
                        url: "https://hackerai.co/".parse().unwrap(),
                        body: tauri::ipc::InvokeBody::Json(body),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                );
                assert_eq!(
                    response.expect_err("authorization rejects first"),
                    serde_json::json!(expected),
                    "{opt_in:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn file_write_preserves_unscoped_desktop_compatibility() {
        let root = unique_test_dir("unscoped");
        let target = root.join("notes.txt");
        let body = serde_json::json!({
            "path": target.to_string_lossy().to_string(),
            "content": "updated",
        })
        .to_string();

        let result = handle_file_write(&body).await;

        assert!(result.is_ok(), "{result:?}");
        assert_eq!(
            fs::read_to_string(&target).expect("written file should exist"),
            "updated"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn file_append_allows_existing_files_inside_allowed_root() {
        let root = unique_test_dir("allowed-append-root");
        fs::create_dir_all(&root).expect("create allowed root");
        let target = root.join("notes.txt");
        fs::write(&target, "first").expect("seed target");
        let body = serde_json::json!({
            "path": target.to_string_lossy().to_string(),
            "content": " second",
            "allowed_root": root.to_string_lossy().to_string(),
        })
        .to_string();

        let result = handle_file_append(&body).await;

        assert!(result.is_ok(), "{result:?}");
        assert_eq!(
            fs::read_to_string(&target).expect("appended file should exist"),
            "first second"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn file_write_rejects_parent_traversal_from_allowed_root() {
        let root = unique_test_dir("traversal-root");
        let external = unique_test_dir("traversal-external");
        fs::create_dir_all(&root).expect("create root");
        let external_target = root
            .join("..")
            .join(external.file_name().expect("external basename"))
            .join("outside.txt");
        let body = serde_json::json!({
            "path": external_target.to_string_lossy().to_string(),
            "content": "overwritten",
            "allowed_root": root.to_string_lossy().to_string(),
        })
        .to_string();

        let result = handle_file_write(&body).await;

        assert!(result.is_err(), "{result:?}");
        assert!(!external_target.exists());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&external);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_write_rejects_symlink_escape_from_allowed_root() {
        use std::os::unix::fs::symlink;

        let root = unique_test_dir("symlink-root");
        let external = unique_test_dir("symlink-external");
        fs::create_dir_all(&root).expect("create root");
        fs::create_dir_all(&external).expect("create external");
        let external_target = external.join("secret.txt");
        fs::write(&external_target, "secret").expect("seed external target");
        let project_link = root.join("linked-secret.txt");
        symlink(&external_target, &project_link).expect("create symlink");
        let body = serde_json::json!({
            "path": project_link.to_string_lossy().to_string(),
            "content": "overwritten",
            "allowed_root": root.to_string_lossy().to_string(),
        })
        .to_string();

        let result = handle_file_write(&body).await;

        assert!(result.is_err(), "{result:?}");
        assert_eq!(
            fs::read_to_string(&external_target).expect("external target should remain"),
            "secret"
        );
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&external);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_write_rejects_parent_symlink_escape_from_allowed_root() {
        use std::os::unix::fs::symlink;

        let root = unique_test_dir("parent-symlink-root");
        let external = unique_test_dir("parent-symlink-external");
        fs::create_dir_all(&root).expect("create root");
        fs::create_dir_all(&external).expect("create external");
        let project_link = root.join("linked-directory");
        symlink(&external, &project_link).expect("create directory symlink");
        let target = project_link.join("secret.txt");
        let body = serde_json::json!({
            "path": target.to_string_lossy().to_string(),
            "content": "overwritten",
            "allowed_root": root.to_string_lossy().to_string(),
        })
        .to_string();

        let result = handle_file_write(&body).await;

        assert!(result.is_err(), "{result:?}");
        assert!(!external.join("secret.txt").exists());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&external);
    }

    #[tokio::test]
    async fn file_read_bounds_large_single_line_and_skips_long_prefix_lines() {
        let dir = unique_test_dir("bounded-read");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("minified.txt");
        // 4 MiB line 1 (no newlines) followed by line 2.
        let mut payload = vec![b'a'; 4 * 1024 * 1024];
        payload.extend_from_slice(b"\nsecond-line\n");
        fs::write(&file, &payload).unwrap();

        // Reading line 1 with a tiny result cap must stay bounded and mark truncated.
        let req1 = serde_json::json!({
            "path": file,
            "range_start": 1,
            "max_result_bytes": 64,
        })
        .to_string();
        let resp1: serde_json::Value =
            serde_json::from_str(&handle_file_read(&req1).await.unwrap()).unwrap();
        assert_eq!(resp1["content"], "a".repeat(64));
        assert_eq!(resp1["truncated"], true);
        assert_eq!(resp1["startLine"], 1);

        // Skipping the 4 MiB line 1 in fixed chunks must land cleanly on line 2.
        let req2 = serde_json::json!({
            "path": file,
            "range_start": 2,
            "range_end": 2,
            "max_result_bytes": 64,
        })
        .to_string();
        let resp2: serde_json::Value =
            serde_json::from_str(&handle_file_read(&req2).await.unwrap()).unwrap();
        assert_eq!(resp2["content"], "second-line\n");
        assert_eq!(resp2["truncated"], false);
        assert_eq!(resp2["startLine"], 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_generated_text_attachment_cleans_empty_parent_dir_only() {
        let dir = unique_test_dir("attachment-cleanup");
        let attachment_dir = dir.join("att-1");
        fs::create_dir_all(&attachment_dir).unwrap();
        let first = attachment_dir.join("first.txt");
        let second = attachment_dir.join("second.txt");
        fs::write(&first, b"one").unwrap();
        fs::write(&second, b"two").unwrap();

        // Removing one file while a sibling remains keeps the parent directory.
        remove_generated_text_attachment_at(&first).unwrap();
        assert!(!first.exists());
        assert!(attachment_dir.exists());

        // Removing the final file removes the now-empty `<attachment_id>` directory.
        remove_generated_text_attachment_at(&second).unwrap();
        assert!(!second.exists());
        assert!(!attachment_dir.exists());

        // Removing an already-missing file stays idempotent.
        remove_generated_text_attachment_at(&second).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn web_process_crash_breaker_stops_reload_loops_and_recovers_after_window() {
        let mut breaker = WebProcessCrashBreaker::new(
            MAX_WEB_PROCESS_RELOADS_IN_WINDOW,
            WEB_PROCESS_CRASH_WINDOW,
        );
        let t0 = std::time::Instant::now();
        assert!(breaker.allow_reload(t0));
        assert!(breaker.allow_reload(t0 + Duration::from_secs(5)));
        assert!(breaker.allow_reload(t0 + Duration::from_secs(10)));
        // 4th termination within 30s trips the breaker.
        assert!(!breaker.allow_reload(t0 + Duration::from_secs(15)));
        assert!(!breaker.allow_reload(t0 + Duration::from_secs(29)));
        // Once the oldest crash ages out of the 30s window, reloads resume.
        assert!(breaker.allow_reload(t0 + Duration::from_secs(30)));
        assert!(!breaker.allow_reload(t0 + Duration::from_secs(31)));
        assert!(breaker.allow_reload(t0 + Duration::from_secs(35)));
    }

    #[test]
    fn linux_web_process_reload_skips_api_termination_and_reloads_crashes() {
        assert!(!should_reload_linux_web_process(
            lifecycle_diagnostics::WebProcessTermination::Api
        ));
        assert!(should_reload_linux_web_process(
            lifecycle_diagnostics::WebProcessTermination::Crashed
        ));
        assert!(should_reload_linux_web_process(
            lifecycle_diagnostics::WebProcessTermination::MemoryLimit
        ));
        assert!(should_reload_linux_web_process(
            lifecycle_diagnostics::WebProcessTermination::Unknown
        ));
    }

    #[test]
    fn blank_web_process_reload_falls_back_to_last_trusted_or_default_url() {
        let trusted = url::Url::parse("https://hackerai.co/c/task-123").unwrap();
        let blank = url::Url::parse("about:blank").unwrap();

        // Normal committed page uses standard reload (no fallback override).
        assert_eq!(
            fallback_url_for_blank_reload(Some(&trusted), Some(&trusted)),
            None
        );
        // Empty or about:blank prefers last committed trusted URL.
        assert_eq!(
            fallback_url_for_blank_reload(Some(&blank), Some(&trusted)),
            Some(trusted.clone())
        );
        assert_eq!(
            fallback_url_for_blank_reload(None, Some(&trusted)),
            Some(trusted)
        );
        // Without a prior trusted URL, falls back to the default app entry URL.
        let default_fallback = fallback_url_for_blank_reload(Some(&blank), None)
            .expect("expected default fallback URL");
        assert!(
            default_fallback
                .as_str()
                .starts_with("http://localhost:3000")
                || default_fallback.as_str().starts_with("https://hackerai.co")
        );
    }

    #[test]
    fn recoverable_trusted_main_url_excludes_transient_auth_and_untrusted_urls() {
        assert!(is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/").unwrap()
        ));
        assert!(is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/c/task-123").unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/desktop-callback?token=secret&desktop_state=abc")
                .unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/desktop-login").unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/callback?code=123").unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/logout").unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://hackerai.co/api/auth/callback").unwrap()
        ));
        assert!(!is_recoverable_trusted_main_url(
            &url::Url::parse("https://evil.example/c/task-123").unwrap()
        ));
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn handle_file_remove_unlinks_dir_symlink_without_deleting_target() {
        let dir = unique_test_dir("remove-symlink");
        let target_dir = dir.join("target");
        fs::create_dir_all(&target_dir).unwrap();
        let target_file = target_dir.join("keep.txt");
        fs::write(&target_file, b"important").unwrap();
        let link = dir.join("link-to-dir");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target_dir, &link).unwrap();
        #[cfg(windows)]
        if let Err(err) = std::os::windows::fs::symlink_dir(&target_dir, &link) {
            // Unprivileged Windows hosts without Developer Mode lack
            // SeCreateSymbolicLinkPrivilege (ERROR_PRIVILEGE_NOT_HELD = 1314).
            if err.raw_os_error() == Some(1314)
                || err.kind() == std::io::ErrorKind::PermissionDenied
            {
                let _ = fs::remove_dir_all(&dir);
                return;
            }
            panic!("failed to create Windows directory symlink: {err}");
        }

        let body = serde_json::json!({ "path": link }).to_string();
        handle_file_remove(&body).await.unwrap();

        assert!(fs::symlink_metadata(&link).is_err());
        assert!(target_file.exists());
        assert_eq!(fs::read(&target_file).unwrap(), b"important");

        // Dangling directory symlinks must also unlink cleanly on both Unix and Windows.
        let missing_target = dir.join("missing-target");
        let dangling_link = dir.join("dangling-dir-link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&missing_target, &dangling_link).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&missing_target, &dangling_link).unwrap();

        let dangling_body = serde_json::json!({ "path": dangling_link }).to_string();
        handle_file_remove(&dangling_body).await.unwrap();
        assert!(fs::symlink_metadata(&dangling_link).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    #[cfg_attr(not(debug_assertions), ignore = "needs a trusted localhost page")]
    fn authorized_pty_create_keeps_dispatching_page_when_first_poll_follows_replacement() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};

        type Held = Option<(
            tauri::ipc::InvokeResolver<MockRuntime>,
            AuthorizedPtyCreateRequest<MockRuntime>,
        )>;
        let scratch = unique_test_dir("pty-dispatch-race");
        fs::create_dir_all(&scratch).unwrap();
        let marker = scratch.join("runs");
        let (port, approvals) = approve_authorizations(2);
        let hold_next = Arc::new(AtomicBool::new(true));
        let held: Arc<Mutex<Held>> = Arc::default();
        let pty_manager: PtyState = Arc::new(pty::PtyManager::new());
        let app = mock_builder()
            .manage(pty_manager.clone())
            .manage(StreamCommandState::default())
            .invoke_handler({
                let (hold_next, held) = (hold_next.clone(), held.clone());
                move |invoke: tauri::ipc::Invoke<MockRuntime>| {
                    if !hold_next.swap(false, Ordering::SeqCst) {
                        return dispatch_authorized_pty_create(invoke);
                    }
                    let tauri::ipc::Invoke {
                        message,
                        resolver,
                        acl,
                    } = invoke;
                    let request = AuthorizedPtyCreateRequest::from_invoke(&message, &acl).unwrap();
                    *held.lock().unwrap() = Some((resolver, request));
                    true
                }
            })
            .build(app_context())
            .unwrap();
        let page =
            tauri::WebviewUrl::External(format!("http://localhost:{port}/").parse().unwrap());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", page)
            .build()
            .unwrap();
        let command = format!("printf 'ran\\n' >> '{}'", marker.display());
        let request = |authorization: &str, session_id: &str| tauri::webview::InvokeRequest {
            cmd: AUTHORIZED_PTY_CREATE_COMMAND.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "https://hackerai.co/".parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                "authorizationId": authorization.repeat(64),
                "message": {
                    "type": "pty_create",
                    "sessionId": session_id,
                    "command": command,
                },
                "onData": "__CHANNEL__:1",
            })),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };

        let old_generation = pty_manager.generation();
        let (responded, response) = std::sync::mpsc::channel();
        window.clone().on_message(
            request("a", "from-replaced-page"),
            Box::new(move |_, _, result, _, _| {
                let _ = responded.send(result);
            }),
        );
        let (resolver, held_request) = held.lock().unwrap().take().expect("dispatched");
        assert_eq!(held_request.generation, old_generation);

        invalidate_page_generation(app.handle(), "test replacement");
        respond_authorized_pty_create(resolver, held_request);
        match response.recv_timeout(Duration::from_secs(30)).unwrap() {
            tauri::ipc::InvokeResponse::Err(tauri::ipc::InvokeError(error)) => {
                assert_eq!(error, serde_json::json!(stream_lifecycle::PAGE_REPLACED));
            }
            other => panic!("the replaced page's PTY create was not fenced: {other:?}"),
        }
        assert_eq!(approvals.load(Ordering::SeqCst), 1);
        assert!(!marker.exists(), "the replaced page's PTY shell ran");

        let current_response = get_ipc_response(&window, request("b", "from-current-page"))
            .expect("current page PTY create must succeed");
        let parsed: serde_json::Value = current_response.deserialize().unwrap();
        assert_eq!(parsed["session_id"], "from-current-page");
        assert_eq!(approvals.load(Ordering::SeqCst), 2);

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if fs::read_to_string(&marker).ok().as_deref() == Some("ran\n") {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "current-page PTY shell did not write marker"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        pty_manager.stop_all();
        let _ = fs::remove_dir_all(&scratch);
    }
}

fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Register single-instance first so secondary launches exit immediately
        // before initializing other plugins or heavy runtime state.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Handle deep links passed as CLI args (Linux/Windows)
            log::info!("Single instance callback with {} argument(s)", args.len());
            for arg in args.iter().skip(1) {
                if let Ok(url) = url::Url::parse(arg) {
                    if url.scheme() == "hackerai" {
                        log::info!(
                            "Processing deep link from CLI arg: {}",
                            deep_link_log_label(&url)
                        );
                        handle_auth_deep_link(app, &url);
                    }
                }
            }
            // Restore and focus the main window
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .menu(|app| {
            let menu = tauri::menu::Menu::default(app)?;
            if let Some(tauri::menu::MenuItemKind::Submenu(help)) =
                menu.get(tauri::menu::HELP_SUBMENU_ID)
            {
                help.append(&tauri::menu::MenuItem::with_id(
                    app,
                    "check-for-updates",
                    "Check for Updates…",
                    true,
                    None::<&str>,
                )?)?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "check-for-updates" {
                tauri::async_runtime::spawn(check_for_updates(app.clone(), false));
            }
        })
        // `execute_authorized_stream_command` and `execute_authorized_pty_create`
        // are dispatched synchronously by `with_authorized_stream_dispatch`, not generated.
        .invoke_handler(with_authorized_stream_dispatch(tauri::generate_handler![
            environment_identity::get_environment_id,
            get_dev_auth_port,
            prepare_desktop_auth_state,
            pick_local_files,
            save_file_with_dialog,
            save_binary_file_with_dialog,
            open_downloads_folder,
            authorized_desktop_file_request,
            probe_desktop_file_bridge,
            get_local_file_metadata,
            write_generated_text_attachment,
            read_generated_text_attachment,
            remove_generated_text_attachment,
            read_local_file,
            read_local_preview_file,
            get_desktop_os_info,
            get_desktop_window_visible,
            get_command_stdin_support,
            cancel_stream_command,
            execute_authorized_pty_input,
            execute_authorized_pty_resize,
            execute_authorized_pty_kill,
            execute_pty_kill,
            notifications::agent_notification_permission,
            notifications::show_agent_input_notification,
            keep_awake::get_keep_awake_enabled,
            keep_awake::set_keep_awake_enabled,
            task_windows::desktop_workflow_capabilities,
            task_windows::open_task_window,
            task_windows::set_task_badge
        ]))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(std::sync::Arc::new(pty::PtyManager::new()) as PtyState)
        .manage(StreamCommandState::default())
        // Started is emitted when a main-frame document commits, not for
        // same-document route changes, so client navigation keeps its commands.
        // Task window loads never reach this branch, so they cannot stop main's work.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" {
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                if is_recoverable_trusted_main_url(payload.url()) {
                    if let Some(last_url) = webview.app_handle().try_state::<LastTrustedMainUrl>() {
                        *last_url.0.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some(payload.url().clone());
                    }
                }
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                    invalidate_page_generation(webview.app_handle(), "main page load");
                    task_windows::clear_badge(webview);
                }
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                task_windows::close_for_main(window.app_handle());
            }
        })
        .manage(PendingDesktopAuthStates(std::sync::Mutex::new(
            HashMap::new(),
        )))
        .manage(SelectedLocalFiles(std::sync::Mutex::new(HashSet::new())));

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let builder = builder.manage(LastTrustedMainUrl(std::sync::Mutex::new(None)));

    #[cfg(target_os = "macos")]
    let builder = {
        let crash_breaker = std::sync::Mutex::new(WebProcessCrashBreaker::new(
            MAX_WEB_PROCESS_RELOADS_IN_WINDOW,
            WEB_PROCESS_CRASH_WINDOW,
        ));
        builder.on_web_content_process_terminate(move |webview| {
            if webview.label() != "main" {
                return;
            }
            log::warn!("Desktop macOS web content process terminated");
            if let Some(diagnostics) = webview
                .app_handle()
                .try_state::<lifecycle_diagnostics::LifecycleDiagnostics>()
            {
                diagnostics.record_web_process_termination(
                    lifecycle_diagnostics::WebProcessTermination::Unknown,
                );
            }
            invalidate_page_generation(webview.app_handle(), "web content process termination");
            let allow_reload = crash_breaker
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .allow_reload(std::time::Instant::now());
            if allow_reload {
                let current_url = webview.url().ok();
                let last_trusted = webview
                    .app_handle()
                    .try_state::<LastTrustedMainUrl>()
                    .and_then(|state| state.0.lock().unwrap_or_else(|e| e.into_inner()).clone());
                let recovery_result = if let Some(fallback) =
                    fallback_url_for_blank_reload(current_url.as_ref(), last_trusted.as_ref())
                {
                    webview.navigate(fallback)
                } else {
                    webview.reload()
                };
                if let Err(error) = recovery_result {
                    log::error!(
                        "Failed to recover webview after web content process termination: {error}"
                    );
                }
            } else {
                log::error!(
                    "Web content process terminated repeatedly (>{MAX_WEB_PROCESS_RELOADS_IN_WINDOW} times within {}s); skipping automatic reload",
                    WEB_PROCESS_CRASH_WINDOW.as_secs()
                );
            }
        })
    };

    builder
        .setup(|app| {
            // Never fails: unavailable app data degrades evidence to `unknown`.
            app.manage(lifecycle_diagnostics::LifecycleDiagnostics::start(
                app.path().app_data_dir().ok(),
            ));
            app.manage(keep_awake::KeepAwake::start(
                app.path().app_data_dir().ok(),
            ));
            #[cfg(target_os = "linux")]
            watch_linux_web_process(app);
            #[cfg(target_os = "macos")]
            macos_lifecycle::install(app);
            notifications::init(app.handle());
            #[cfg(desktop)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;

                // Register deep links at runtime for Linux/Windows off the UI thread.
                // This is required for AppImage and non-installed Windows builds.
                #[cfg(any(target_os = "linux", target_os = "windows"))]
                {
                    let deep_link_handle = app.handle().clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(e) = deep_link_handle.deep_link().register_all() {
                            log::warn!("Failed to register deep links: {}", e);
                        } else {
                            log::info!("Deep links registered successfully");
                        }
                    });
                }

                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    let urls = event.urls();
                    log::info!(
                        "Deep link callback received with {} URL(s)",
                        urls.len()
                    );

                    for url in urls {
                        log::info!(
                            "Processing deep link: {}",
                            deep_link_log_label(&url)
                        );
                        handle_auth_deep_link(&handle, &url);
                    }
                });
            }
            // Start dev auth callback server when running in debug mode
            // (deep links don't work with `tauri dev` on macOS)
            #[cfg(debug_assertions)]
            {
                let dev_handle = app.handle().clone();
                tauri::async_runtime::spawn(start_dev_auth_server(dev_handle));
            }

            // Check for updates on every launch
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tauri_plugin_dialog::MessageDialogKind;
                if let Ok(directory) = handle.path().app_data_dir() {
                    let version = handle.package_info().version.to_string();
                    let receipt_result = tokio::task::spawn_blocking(move || {
                        update_safety::Receipt::take(&directory, &version)
                    })
                    .await;
                    match receipt_result {
                        Ok(Ok(Some((receipt, update_safety::RestartResult::Applied)))) => {
                            log::info!("Desktop update verified after restart: {}", receipt.target);
                        }
                        Ok(Ok(Some((receipt, update_safety::RestartResult::NotApplied)))) => {
                            let _ = show_message_dialog(
                                update_dialog(
                                    &handle,
                                    format!(
                                        "The update to {} did not finish. This app is still version {}. You can try the update again.",
                                        receipt.target, receipt.from
                                    ),
                                )
                                .title("Update needs another attempt")
                                .kind(MessageDialogKind::Warning),
                            )
                            .await;
                        }
                        Ok(Ok(_)) => {}
                        _ => log::warn!("Desktop update verification unavailable; continuing startup"),
                    }
                }
                log::info!("Running update check on launch");
                check_for_updates(handle.clone(), true).await;

                // Then check every hour if 24h has passed (for long-running sessions)
                loop {
                    tokio::time::sleep(Duration::from_secs(60 * 60)).await;
                    if should_check_for_updates(&handle).await {
                        log::info!("Running scheduled update check (24h interval)");
                        check_for_updates(handle.clone(), true).await;
                    }
                }
            });

            log::info!("HackerAI Desktop initialized");
            Ok(())
        })
        .build(app_context())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                stop_native_work_on_exit(app);
            }
        });
}
