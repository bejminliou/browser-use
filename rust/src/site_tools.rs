//! Local, URL-scoped routines. Only the explicit save/delete commands write
//! definitions. Discovery never consults page-supplied definitions.
mod steps;

use crate::format::clip_text;
use crate::peer::PeerClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use url::Url;

type Result<T> = std::result::Result<T, String>;
type Fields = Map<String, Value>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    name: String,
    #[serde(rename = "match")]
    patterns: Vec<String>,
    description: String,
    #[serde(default)]
    params: BTreeMap<String, Parameter>,
    steps: Vec<Fields>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<Fields>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Parameter {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    default: Option<Value>,
    #[serde(default)]
    description: String,
}

impl Parameter {
    fn accepts(&self, value: &Value) -> bool {
        match self.kind.as_str() {
            "string" => value.is_string(),
            "boolean" => value.is_boolean(),
            "number" => value.is_number(),
            "integer" => value.is_i64() || value.is_u64(),
            _ => false,
        }
    }
}

fn identifier(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

impl Definition {
    fn validate(&self) -> Result<()> {
        if !identifier(&self.name) || self.name != self.name.to_ascii_lowercase() {
            return Err("Use a snake_case tool name starting with a letter".into());
        }
        if self.description.trim().is_empty() || self.description.contains(['\r', '\n']) {
            return Err("Provide a one-line description".into());
        }
        if self.patterns.is_empty() {
            return Err("Provide at least one URL match pattern".into());
        }
        for pattern in &self.patterns {
            parse_pattern(pattern)?;
        }
        for (name, param) in &self.params {
            if !identifier(name)
                || !matches!(
                    param.kind.as_str(),
                    "string" | "integer" | "number" | "boolean"
                )
                || param.default.as_ref().is_some_and(|v| !param.accepts(v))
            {
                return Err(format!("Invalid parameter or default for {name}"));
            }
        }
        if self.steps.is_empty() {
            return Err("Provide at least one step".into());
        }
        steps::validate(self)
    }

    fn matches(&self, url: &Url) -> bool {
        if !matches!(url.scheme(), "http" | "https") {
            return false;
        }
        self.patterns.iter().any(|pattern| {
            let Ok(pattern) = parse_pattern(pattern) else {
                return false;
            };
            pattern.origin() == url.origin()
                && glob(
                    &pattern[url::Position::BeforePath..],
                    &url[url::Position::BeforePath..],
                )
        })
    }

    fn summary(&self) -> String {
        let params = self
            .params
            .iter()
            .map(|(name, p)| {
                let optional = if p.required && p.default.is_none() {
                    ""
                } else {
                    "?"
                };
                format!("{name}{optional}: {}", p.kind)
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("- {}({params}): {}", self.name, self.description)
    }
}

// Never match '*' against the authority, credentials or scheme.
fn parse_pattern(raw: &str) -> Result<Url> {
    let invalid = || {
        format!(
            "Invalid URL pattern {raw:?}. Use a literal HTTP(S) origin and * in the path or query."
        )
    };
    let url = Url::parse(raw).map_err(|_| invalid())?;
    let authority = raw
        .split_once("://")
        .ok_or_else(invalid)?
        .1
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if !matches!(url.scheme(), "http" | "https")
        || authority.is_empty()
        || authority.contains(['*', '@'])
        || url.host_str().is_none_or(|h| h.contains('*'))
        || raw.contains('\\')
        || raw.chars().any(char::is_whitespace)
    {
        return Err(invalid());
    }
    Ok(url)
}

fn glob(pattern: &str, value: &str) -> bool {
    let Some((first, rest)) = pattern.split_once('*') else {
        return pattern == value;
    };
    let Some(mut tail) = value.strip_prefix(first) else {
        return false;
    };
    let mut parts = rest.split('*');
    let last = parts.next_back().unwrap_or_default();
    for part in parts {
        let Some((_, after)) = tail.split_once(part) else {
            return false;
        };
        tail = after;
    }
    tail.ends_with(last)
}

fn directory() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("ORANGE_SITE_TOOLS_DIR").filter(|s| !s.is_empty()) {
        return Ok(dir.into());
    }
    let home = std::env::var_os("HOME").ok_or("Cannot locate home directory")?;
    Ok(PathBuf::from(home).join(".orange-mcp/site-tools"))
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    tools: Vec<Definition>,
}

type Library = BTreeMap<PathBuf, Catalog>;

fn load(dir: &Path, strict: bool) -> Result<Library> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Library::new()),
        Err(e) => return Err(e.to_string()),
    };
    let mut library = Library::new();
    let mut names = HashSet::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "json")
            || !entry.file_type().map_err(|e| e.to_string())?.is_file()
        {
            continue;
        }
        let read = || -> Result<Catalog> {
            let file = File::open(&path).map_err(|e| e.to_string())?;
            let catalog: Catalog = serde_json::from_reader(file).map_err(|e| e.to_string())?;
            for tool in &catalog.tools {
                tool.validate()?;
            }
            Ok(catalog)
        };
        match read() {
            Ok(catalog) => {
                for tool in &catalog.tools {
                    if !names.insert(tool.name.clone()) {
                        return Err(format!("Duplicate site tool {}", tool.name));
                    }
                }
                library.insert(path, catalog);
            }
            Err(e) if strict => return Err(format!("{}: {e}", path.display())),
            Err(_) => continue, // A malformed local file must not break page discovery.
        }
    }
    Ok(library)
}

fn edit(
    dir: &Path,
    name: &str,
    definition: Option<Definition>,
    file: Option<&str>,
) -> Result<String> {
    if !identifier(name) {
        return Err("Invalid site tool name".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // Serialize read/modify/write across MCP processes, including grouped files.
    let lock = File::open(dir).map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let mut library = load(dir, true)?;
    let current = library
        .iter()
        .find(|(_, c)| c.tools.iter().any(|t| t.name == name))
        .map(|(path, _)| path.clone());
    let path = if let Some(file) = file {
        if !file.ends_with(".json")
            || file.starts_with('.')
            || !file
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return Err("file must be a simple .json filename".into());
        }
        let path = dir.join(file);
        if current.as_ref().is_some_and(|p| p != &path) {
            return Err(format!(
                "{name} already exists in a different file. Omit file to update it."
            ));
        }
        path
    } else {
        current.unwrap_or_else(|| dir.join(format!("{name}.json")))
    };
    if !library.contains_key(&path) && path.symlink_metadata().is_ok() {
        return Err("Refusing to replace an unrecognized site tool file".into());
    }
    let catalog = library.entry(path.clone()).or_default();
    let before = catalog.tools.len();
    catalog.tools.retain(|t| t.name != name);
    let verb = if let Some(tool) = definition {
        catalog.tools.push(tool);
        "Saved"
    } else {
        if before == catalog.tools.len() {
            return Err(format!("Unknown site tool {name}"));
        }
        "Deleted"
    };
    if catalog.tools.is_empty() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    } else {
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        serde_json::to_writer_pretty(&mut tmp, catalog).map_err(|e| e.to_string())?;
        tmp.write_all(b"\n")
            .and_then(|_| tmp.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        tmp.persist(path).map_err(|e| e.to_string())?;
    }
    Ok(format!("{verb} site tool {name}."))
}

fn listing(library: &Library, raw: &str) -> Result<String> {
    let url = Url::parse(raw).map_err(|e| format!("Invalid URL: {e}"))?;
    let mut lines = Vec::new();
    for tool in library
        .values()
        .flat_map(|c| &c.tools)
        .filter(|t| t.matches(&url))
    {
        if lines.is_empty() {
            lines.push("Site tools available (run with browser_site_tool):".into());
        }
        lines.push(tool.summary());
    }
    Ok(lines.join("\n"))
}

pub async fn discover(mut text: String, url: &str) -> String {
    let Ok(dir) = directory() else { return text };
    let url = url.to_owned();
    if let Ok(Ok(footer)) =
        tokio::task::spawn_blocking(move || listing(&load(&dir, false)?, &url)).await
    {
        if !footer.is_empty() {
            text.push_str("\n\n");
            text.push_str(&footer);
        }
    }
    text
}

async fn current(peer: &PeerClient, id: Option<i64>) -> Result<(i64, String)> {
    let response = peer
        .command(json!({"action":"url"}), id, 10000)
        .await
        .map_err(|e| e.message)?;
    let tab = response["tabId"].as_i64().or(id).ok_or("Missing tab ID")?;
    if id.is_some_and(|expected| expected != tab) {
        return Err("Tab changed unexpectedly".into());
    }
    Ok((
        tab,
        response["url"].as_str().ok_or("Missing tab URL")?.into(),
    ))
}

pub async fn call(peer: &PeerClient, args: Fields) -> Result<String> {
    let dir = directory()?;
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or("Missing action")?;
    let allowed: &[&str] = match action {
        "save" => &["tool", "file"],
        "delete" => &["name"],
        "list" => &["tabId", "url"],
        "run" => &["name", "tabId", "args"],
        _ => return Err("Expected run, list, save or delete".into()),
    };
    if let Some(key) = args
        .keys()
        .find(|key| *key != "action" && !allowed.contains(&key.as_str()))
    {
        return Err(format!("Unexpected field {key} for {action}"));
    }
    if matches!(action, "save" | "delete") {
        return tokio::task::spawn_blocking(move || {
            if args["action"] == "delete" {
                return edit(
                    &dir,
                    args.get("name")
                        .and_then(Value::as_str)
                        .ok_or("Missing name")?,
                    None,
                    None,
                );
            }
            let tool: Definition =
                serde_json::from_value(args.get("tool").ok_or("Missing tool")?.clone())
                    .map_err(|e| e.to_string())?;
            tool.validate()?;
            let file = args
                .get("file")
                .map(|v| v.as_str().ok_or("Invalid filename"))
                .transpose()?;
            edit(&dir, &tool.name.clone(), Some(tool), file)
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let id = args
        .get("tabId")
        .map(|v| {
            v.as_i64()
                .filter(|n| (1..=9007199254740991).contains(n))
                .ok_or("Invalid tabId")
        })
        .transpose()?;
    let library = tokio::task::spawn_blocking(move || load(&dir, true))
        .await
        .map_err(|e| e.to_string())??;
    if action == "list" {
        let url = match args.get("url") {
            Some(_) if id.is_some() => return Err("Specify either url or tabId".into()),
            Some(url) => url.as_str().ok_or("Invalid URL")?.into(),
            None => current(peer, id).await?.1,
        };
        let result = listing(&library, &url)?;
        return Ok(if result.is_empty() {
            "No matching site tools.".into()
        } else {
            result
        });
    }
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .ok_or("Missing name")?;
    let tool = library
        .values()
        .flat_map(|c| &c.tools)
        .find(|t| t.name == name)
        .ok_or_else(|| format!("Unknown site tool {name}"))?;
    let params = match args.get("args") {
        Some(Value::Object(fields)) => fields.clone(),
        None => Fields::new(),
        _ => return Err("args must be an object".into()),
    };
    let result = steps::run(peer, id, tool, params).await?;
    Ok(clip_text(&result, 80000))
}
