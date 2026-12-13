//! Bundled and personal URL-scoped routines. Only the explicit save/delete commands write
//! definitions. Discovery never consults page-supplied definitions.
mod catalog;
mod steps;

use catalog::Library;

use crate::format::clip_text;
use crate::peer::PeerClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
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
    if let Some(dir) = std::env::var_os("BROWSER_USE_SITE_TOOLS_DIR").filter(|s| !s.is_empty()) {
        return Ok(dir.into());
    }
    let home = std::env::var_os("HOME").ok_or("Cannot locate home directory")?;
    Ok(PathBuf::from(home).join(".browser-use/site-tools"))
}

pub async fn discover(mut text: String, url: &str) -> String {
    let Ok(dir) = directory() else { return text };
    let url = url.to_owned();
    if let Ok(Ok(footer)) =
        tokio::task::spawn_blocking(move || Library::load(&dir)?.listing(Some(&url))).await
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
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or("Missing action")?;
    let allowed: &[&str] = match action {
        "save" | "validate" => &["tool", "file"],
        "inspect" | "delete" => &["name"],
        "catalog" | "check" | "guide" => &[],
        "list" => &["tabId", "url"],
        "run" => &["name", "tabId", "args"],
        "test" => &["tool", "tabId", "args"],
        _ => return Err(format!("Unknown site-tool action {action}")),
    };
    if let Some(key) = args
        .keys()
        .find(|key| *key != "action" && !allowed.contains(&key.as_str()))
    {
        return Err(format!("Unexpected field {key} for {action}"));
    }
    if action == "guide" {
        return Ok(include_str!("../../site-tools/GUIDE.md").into());
    }
    let id = args
        .get("tabId")
        .map(|v| {
            v.as_i64()
                .filter(|n| (1..=9007199254740991).contains(n))
                .ok_or("Invalid tabId")
        })
        .transpose()?;
    let name = || {
        args.get("name")
            .and_then(Value::as_str)
            .ok_or("Missing name")
    };
    let params = || match args.get("args") {
        Some(Value::Object(fields)) => Ok(fields.clone()),
        None => Ok(Fields::new()),
        _ => Err("args must be an object"),
    };
    if matches!(action, "save" | "validate" | "test") {
        let tool: Definition =
            serde_json::from_value(args.get("tool").ok_or("Missing tool")?.clone())
                .map_err(|e| e.to_string())?;
        tool.validate()?;
        let file = args
            .get("file")
            .map(|v| v.as_str().ok_or("Invalid filename"))
            .transpose()?;
        match action {
            "test" => {
                let output = steps::run(peer, id, &tool, params()?).await?;
                return Ok(clip_text(&output, 80000));
            }
            "validate" => {
                if let Some(path) = file {
                    catalog::validate_location(&tool, path)?;
                }
                return Ok(format!("Validated site tool {}.", tool.name));
            }
            _ => {
                let file = file.map(str::to_owned);
                let dir = directory()?;
                return tokio::task::spawn_blocking(move || {
                    catalog::edit(&dir, &tool.name.clone(), Some(tool), file.as_deref())
                })
                .await
                .map_err(|e| e.to_string())?;
            }
        }
    }
    let dir = directory()?;
    if action == "delete" {
        let name = name()?.to_owned();
        return tokio::task::spawn_blocking(move || catalog::edit(&dir, &name, None, None))
            .await
            .map_err(|e| e.to_string())?;
    }
    let library = tokio::task::spawn_blocking(move || Library::load(&dir))
        .await
        .map_err(|e| e.to_string())??;
    match action {
        "check" => library.check(),
        "catalog" => library.listing(None),
        "inspect" => {
            serde_json::to_string_pretty(&library.find(name()?)?).map_err(|e| e.to_string())
        }
        "list" => {
            let url = match args.get("url") {
                Some(_) if id.is_some() => return Err("Specify either url or tabId".into()),
                Some(url) => url.as_str().ok_or("Invalid URL")?.into(),
                None => current(peer, id).await?.1,
            };
            let result = library.listing(Some(&url))?;
            Ok(if result.is_empty() {
                "No matching site tools.".into()
            } else {
                result
            })
        }
        "run" => {
            let tool = library.find(name()?)?.tool;
            let result = steps::run(peer, id, tool, params()?).await?;
            Ok(clip_text(&result, 80000))
        }
        _ => unreachable!(),
    }
}
