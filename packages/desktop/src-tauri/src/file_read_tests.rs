use serde_json::{json, Value};

const DEFAULT_CAP: usize = 1024 * 1024;

struct Fixture {
    root: std::path::PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("hackerai-file-read-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        Self { root }
    }

    async fn read(&self, bytes: &[u8], mut request: Value) -> Value {
        let path = self.root.join(format!("{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&path, bytes).unwrap();
        request["path"] = json!(path);
        let response = crate::handle_file_read(&request.to_string()).await.unwrap();
        serde_json::from_str(&response).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn content(response: &Value) -> &str {
    response["content"].as_str().unwrap()
}

#[tokio::test]
async fn file_read_drops_a_valid_character_split_by_the_default_cap() {
    let fixture = Fixture::new();
    let mut bytes = vec![b'a'; DEFAULT_CAP - 1];
    bytes.extend_from_slice("€tail\n".as_bytes());

    let response = fixture.read(&bytes, json!({"range_start": 1})).await;

    let text = content(&response);
    let tail = &text[text.len().saturating_sub(4)..];
    // Compare length and tail first so a failure does not print a megabyte.
    assert_eq!((text.len(), tail), (DEFAULT_CAP - 1, "aaaa"));
    assert!(text == "a".repeat(DEFAULT_CAP - 1));
    assert_eq!(response["truncated"], true);
    assert_eq!(response["startLine"], 1);
}

#[tokio::test]
async fn file_read_keeps_output_within_small_caps() {
    let fixture = Fixture::new();
    // (source bytes, request, expected content, expected truncated)
    let cases: [(&[u8], Value, &str, bool); 8] = [
        // Valid characters split by the cap are dropped whole.
        ("aé".as_bytes(), json!({"max_result_bytes": 2}), "a", true),
        ("ab€".as_bytes(), json!({"max_result_bytes": 4}), "ab", true),
        ("a😀".as_bytes(), json!({"max_result_bytes": 4}), "a", true),
        // A selected range keeps its own lines when the cap splits one.
        (
            "one\ntwo€\nthree\n".as_bytes(),
            json!({"range_start": 2, "range_end": 3, "max_result_bytes": 5}),
            "two",
            true,
        ),
        // Exact fit and plain ASCII are unchanged.
        (
            "a\n€".as_bytes(),
            json!({"max_result_bytes": 5}),
            "a\n€",
            false,
        ),
        (b"abcdef", json!({"max_result_bytes": 3}), "abc", true),
        // Genuine invalid source bytes stay visible as replacements, and the
        // cap counts their encoded size.
        (
            b"a\xff\xe2\x82\xac",
            json!({"max_result_bytes": 4}),
            "a\u{FFFD}",
            true,
        ),
        (b"a\xff\xffb", json!({"max_result_bytes": 3}), "a", true),
    ];

    let mut failures = Vec::new();
    for (bytes, request, expected, truncated) in cases {
        let response = fixture.read(bytes, request.clone()).await;
        let actual = (content(&response), response["truncated"].as_bool());
        if actual != (expected, Some(truncated)) {
            failures.push(format!(
                "{bytes:?} {request}: got {actual:?}, want {:?}",
                (expected, truncated)
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn file_read_preserves_uncapped_invalid_bytes_and_range_metadata() {
    let fixture = Fixture::new();

    let response = fixture
        .read(
            b"skip\na\xffb\r\nlast\n",
            json!({"range_start": 2, "range_end": 2}),
        )
        .await;

    assert_eq!(content(&response), "a\u{FFFD}b\r\n");
    assert_eq!(response["truncated"], false);
    assert_eq!(response["startLine"], 2);
    assert_eq!(response["totalLines"], 3);
}

#[test]
fn swar_newline_count_matches_scalar_across_borrow_edge_cases() {
    // Specifically exercises 0x0A followed by 0x0B / 0x09 / 0x0A across every
    // 8-byte alignment where a borrowing SWAR formula would false-positive.
    let cases: [&[u8]; 7] = [
        b"",
        b"\n",
        b"\n\x0b\n\x0b\n\x0b\n\x0b\n",
        b"a\n\x0b\x09\x00\xff\x7f\x80\n\x0b",
        b"\x0a\x0a\x0a\x0a\x0a\x0a\x0a\x0a\x0b",
        b"0123456\n\x0b89abcdef\x0b\n",
        &[
            0x0b, 0x0a, 0x0b, 0x0a, 0x09, 0x0a, 0x00, 0x0a, 0x0b, 0x01, 0x80, 0x7f,
        ],
    ];
    for case in cases {
        let expected = case.iter().filter(|&&b| b == b'\n').count() as u64;
        assert_eq!(
            crate::count_newlines_swar(case),
            expected,
            "mismatch for {:?}",
            case
        );
    }

    // Exhaustive 0..=255 sliding pattern across all 8 alignments.
    let mut all_bytes = Vec::with_capacity(2048);
    for shift in 0..8usize {
        for b in 0u8..=255 {
            all_bytes.push(b);
            if (b as usize + shift) % 5 == 0 {
                all_bytes.push(b'\n');
                all_bytes.push(0x0b);
            }
        }
    }
    let expected = all_bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    assert_eq!(crate::count_newlines_swar(&all_bytes), expected);
}

#[test]
fn streaming_authorized_message_digest_matches_canonical_sha256() {
    use sha2::{Digest, Sha256};

    let payloads = [
        json!({}),
        json!({"type": "file_stat", "path": "/tmp/example.txt"}),
        json!({
            "type": "file_write",
            "path": "/tmp/unicode-€-😀.txt",
            "content": "line 1\n\"quoted\" \\ slash \u{0000} € 😀\n".repeat(400),
            "isBase64": false,
            "nested": [1, true, null, {"a": "b"}]
        }),
    ];
    for payload in payloads {
        let expected = format!(
            "{:x}",
            Sha256::digest(&serde_json::to_vec(&payload).unwrap())
        );
        let actual = crate::authorized_message_digest(&payload).unwrap();
        assert_eq!(actual, expected);
    }
}

#[tokio::test]
async fn dispatch_desktop_file_request_handles_all_file_ops_without_json_roundtrip() {
    let fixture = Fixture::new();
    let target = fixture.root.join("dispatch.txt");
    let target_str = target.to_string_lossy().to_string();

    let missing = crate::dispatch_desktop_file_request(json!({
        "type": "file_stat",
        "path": target_str,
    }))
    .await
    .unwrap();
    assert_eq!(missing["kind"], "missing");

    let wrote = crate::dispatch_desktop_file_request(json!({
        "type": "file_write",
        "path": target_str,
        "content": "alpha\nbeta\ngamma\n",
        "is_base64": false,
    }))
    .await
    .unwrap();
    assert_eq!(wrote["ok"], true);

    let appended = crate::dispatch_desktop_file_request(json!({
        "type": "file_append",
        "path": target_str,
        "content": "delta\n",
        "is_base64": false,
    }))
    .await
    .unwrap();
    assert_eq!(appended["ok"], true);

    let read = crate::dispatch_desktop_file_request(json!({
        "type": "file_read",
        "path": target_str,
        "range_start": 2,
        "range_end": 3,
    }))
    .await
    .unwrap();
    assert_eq!(read["content"], "beta\ngamma\n");
    assert_eq!(read["totalLines"], 4);
    assert_eq!(read["startLine"], 2);
    assert_eq!(read["truncated"], false);

    let list = crate::dispatch_desktop_file_request(json!({
        "type": "file_list",
        "path": fixture.root.to_string_lossy().to_string(),
    }))
    .await
    .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["name"], "dispatch.txt");

    let removed = crate::dispatch_desktop_file_request(json!({
        "type": "file_remove",
        "path": target_str,
    }))
    .await
    .unwrap();
    assert_eq!(removed["ok"], true);

    let err = crate::dispatch_desktop_file_request(json!({
        "type": "unknown_op",
        "path": target_str,
    }))
    .await
    .unwrap_err();
    assert!(err.contains("Unsupported desktop file request type"));
}

#[tokio::test]
async fn file_read_handles_empty_and_large_streaming_paths() {
    let fixture = Fixture::new();

    let empty = fixture.read(b"", json!({})).await;
    assert_eq!(content(&empty), "");
    assert_eq!(empty["totalLines"], 0);
    assert_eq!(empty["truncated"], false);

    // Explicit range on an empty file keeps existing range validation error.
    let empty_path = fixture.root.join("empty-ranged.txt");
    std::fs::write(&empty_path, b"").unwrap();
    let range_err = crate::handle_file_read(
        &json!({
            "path": empty_path,
            "range_start": 1,
            "range_end": 1,
        })
        .to_string(),
    )
    .await
    .unwrap_err();
    assert!(range_err.contains("Invalid start_line: 1. File has 0 lines"));

    // Trigger large-file path with small max_full_bytes: both tooLarge and ranged.
    let lines = (1..=200)
        .map(|i| format!("line-{i:04}-payload\n"))
        .collect::<String>();
    let too_large = fixture
        .read(lines.as_bytes(), json!({"max_full_bytes": 128}))
        .await;
    assert_eq!(too_large["tooLarge"], true);
    assert_eq!(too_large["totalLines"], 200);

    let ranged_large = fixture
        .read(
            lines.as_bytes(),
            json!({"max_full_bytes": 128, "range_start": 150, "range_end": 152}),
        )
        .await;
    assert_eq!(
        content(&ranged_large),
        "line-0150-payload\nline-0151-payload\nline-0152-payload\n"
    );
    assert_eq!(ranged_large["startLine"], 150);
    assert_eq!(ranged_large["totalLines"], 0);
    assert_eq!(ranged_large["truncated"], false);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn file_read_reads_linux_proc_file_with_zero_metadata_size() {
    let response = crate::handle_file_read(
        &json!({
            "path": "/proc/version",
        })
        .to_string(),
    )
    .await
    .unwrap();
    let parsed: Value = serde_json::from_str(&response).unwrap();
    assert!(
        !content(&parsed).is_empty(),
        "expected /proc/version content even though metadata.len() == 0"
    );
    assert!(parsed["totalLines"].as_u64().unwrap_or(0) >= 1);

    // Zero-metadata virtual file larger than max_full_bytes must return bounded
    // truncated content directly without scanning to EOF.
    let capped_response = crate::handle_file_read(
        &json!({
            "path": "/proc/version",
            "max_full_bytes": 16,
        })
        .to_string(),
    )
    .await
    .unwrap();
    let capped: Value = serde_json::from_str(&capped_response).unwrap();
    assert!(!content(&capped).is_empty());
    assert!(content(&capped).len() <= 16);
    assert_eq!(capped["truncated"], true);
    assert_eq!(capped["totalLines"], 0);
}
