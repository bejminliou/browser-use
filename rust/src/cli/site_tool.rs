//! Authoring files and promotion are CLI-only. No MCP argument can write into a checkout.
use super::{append_newline, help_text, open_peer, parse_options, write_stdout};
use crate::peer::PeerClient;
use crate::site_tools::call;
use serde_json::{json, Map, Value};
use std::{fs, io::Write, path::Path};

fn parse(input: &str) -> Result<Value, String> {
    serde_json::from_str(input).map_err(|e| format!("Invalid JSON: {e}"))
}

fn definition(input: &str) -> Result<Value, String> {
    let Some(file) = input.strip_prefix('@') else {
        return parse(input);
    };
    let value = parse(&fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?)?;
    if let Some(entries) = value.get("tools") {
        return match entries.as_array().map(Vec::as_slice) {
            Some([only]) => Ok(only.clone()),
            _ => Err("Supply a single definition or a one-tool catalog".into()),
        };
    }
    Ok(value.get("tool").unwrap_or(&value).clone())
}

async fn promote(peer: &PeerClient, name: &str, file: &str) -> Result<String, String> {
    let root = Path::new("site-tools");
    if !Path::new("Cargo.toml").is_file() || !root.join("GUIDE.md").is_file() || root.is_symlink() {
        return Err("Run promote at the browser-use repository root".into());
    }
    let mut args = Map::new();
    args.insert("action".into(), json!("inspect"));
    args.insert("name".into(), json!(name));
    let entry = parse(&call(peer, args).await?)?;
    if entry["source"] != "local" {
        return Err("Only a personal tool can be promoted".into());
    }
    let (host, filename) = file.split_once('/').ok_or("Use hostname/file.json")?;
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err("Use a literal hostname directory".into());
    }
    let mut validate = Map::new();
    validate.insert("action".into(), json!("validate"));
    validate.insert("file".into(), json!(file));
    validate.insert("tool".into(), entry["tool"].clone());
    call(peer, validate).await?;
    let directory = root.join(host);
    if directory.is_symlink() {
        return Err("Refusing a symlinked host directory".into());
    }
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let path = directory.join(filename);
    let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(&json!({"tools":[entry["tool"]]}))
        .map_err(|e| e.to_string())?;
    writeln!(temp, "{body}").map_err(|e| e.to_string())?;
    temp.persist_noclobber(&path)
        .map_err(|e| format!("Cannot create {}: {}", path.display(), e.error))?;
    Ok(format!("Created {}. Review for private data and run just check-site-tools before committing. Your local copy still overrides the shared one.",path.display()))
}

pub(super) async fn command(argv: &[String]) -> Result<i32, String> {
    let parsed = parse_options(argv)?;
    if parsed.flag("help") {
        write_stdout(&help_text());
        return Ok(0);
    }
    if parsed.flags.keys().any(|key| key != "tab") {
        return Err("Only --tab applies to site-tool".into());
    }
    let (action, rest) = parsed
        .positionals
        .split_first()
        .ok_or("Try browser-use site-tool guide")?;
    let mut args = Map::new();
    args.insert("action".into(), json!(action));
    if let Some(id) = parsed.tab_id()? {
        args.insert("tabId".into(), json!(id));
    }
    match (action.as_str(), rest) {
        ("guide" | "list" | "catalog" | "check", []) => {}
        ("list", [url]) => {
            args.insert("url".into(), json!(url));
        }
        ("inspect" | "delete", [name]) => {
            args.insert("name".into(), json!(name));
        }
        ("run" | "test", [first, params @ ..]) if params.len() <= 1 => {
            if action == "run" {
                args.insert("name".into(), json!(first));
            } else {
                args.insert("tool".into(), definition(first)?);
            }
            if let Some(p) = params.first() {
                args.insert("args".into(), parse(p)?);
            }
        }
        ("save" | "validate", [input, file @ ..]) if file.len() <= 1 => {
            args.insert("tool".into(), definition(input)?);
            if let Some(file) = file.first() {
                args.insert("file".into(), json!(file));
            }
        }
        ("promote", [_, _]) if parsed.flags.is_empty() => {}
        _ => return Err("Invalid site-tool arguments. See browser-use site-tool --help".into()),
    }
    // File operations should work on build hosts without creating a pairing secret.
    let peer = if matches!(action.as_str(), "run" | "test") || action == "list" && rest.is_empty() {
        open_peer().await?
    } else {
        PeerClient::new(0, String::new())
    };
    let outcome = if action == "promote" {
        promote(&peer, &rest[0], &rest[1]).await
    } else {
        call(&peer, args).await
    };
    peer.close().await;
    write_stdout(&append_newline(outcome?));
    Ok(0)
}
