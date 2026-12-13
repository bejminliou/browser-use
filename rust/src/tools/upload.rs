//! Transfer files in a single authenticated command. Only basenames leave the host.
use super::{
    command, input_error, require_string, tab_id, PeerClient, ToolError, ToolResult,
    DEFAULT_TIMEOUT_MS,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use std::path::Path;
use tokio::io::AsyncReadExt;

const MAX_BYTES: u64 = 32 * 1024 * 1024;
const TOOL: &str = "browser_upload";

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

pub(super) async fn upload(
    peer: &PeerClient,
    args: &Map<String, Value>,
) -> Result<ToolResult, ToolError> {
    let target = require_string(TOOL, args, "target")?;
    if target.trim().is_empty() {
        return Err(input_error(TOOL, "empty target"));
    }
    let tab = tab_id(args);
    if args.contains_key("tabId")
        && !matches!(args["tabId"].as_u64(), Some(1..=9_007_199_254_740_991))
    {
        return Err(input_error(TOOL, "invalid tabId"));
    }
    let paths = args
        .get("paths")
        .and_then(Value::as_array)
        .filter(|a| (1..=256).contains(&a.len()))
        .ok_or_else(|| input_error(TOOL, "provide 1 to 256 paths"))?;
    let mut remaining = MAX_BYTES;
    let mut files = Vec::new();
    for value in paths {
        let path = Path::new(
            value
                .as_str()
                .ok_or_else(|| input_error(TOOL, "paths must be strings"))?,
        );
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or_else(|| input_error(TOOL, "invalid filename"))?;
        let io_error = |e| ToolError(format!("Cannot read {name}: {e}"));
        let check = |meta: std::fs::Metadata| {
            if !meta.is_file() {
                return Err(ToolError(format!("{name} is not a regular file")));
            }
            if meta.len() > remaining {
                return Err(ToolError("Upload exceeds 32 MiB total".into()));
            }
            Ok(())
        };
        check(tokio::fs::metadata(path).await.map_err(io_error)?)?;
        let file = tokio::fs::File::open(path).await.map_err(io_error)?;
        check(file.metadata().await.map_err(io_error)?)?;
        // Bound the actual read even if the file grows after the metadata checks.
        let mut bytes = Vec::new();
        file.take(remaining + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(io_error)?;
        remaining = remaining
            .checked_sub(bytes.len() as u64)
            .ok_or_else(|| ToolError("Upload exceeds 32 MiB total".into()))?;
        files.push(json!({"name":name,"mimeType":mime(path),"base64":STANDARD.encode(bytes)}));
    }
    let count = files.len();
    let result = command(
        peer,
        json!({"action":"set_files","selector":target,"files":files}),
        tab,
        DEFAULT_TIMEOUT_MS,
    )
    .await?;
    if result["files"].as_array().map(Vec::len) != Some(count) {
        return Err(ToolError(
            "The page did not confirm the selected files".into(),
        ));
    }
    Ok(ToolResult::text(format!(
        "Attached {count} file{} to {target}.",
        if count == 1 { "" } else { "s" }
    )))
}
