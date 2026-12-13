//! Validate and render individual commands. Interpolation is single-pass and
//! touches values only, so a parameter cannot introduce a new command or key.
use super::{current, identifier, Definition, Fields, PeerClient, Result, Url, Value};
use crate::format::{format_snapshot, normalize_ref};
use serde_json::json;

fn render(template: &Value, values: &Fields) -> Result<Value> {
    if let Some(items) = template.as_array() {
        return items
            .iter()
            .map(|item| render(item, values))
            .collect::<Result<Vec<_>>>()
            .map(Value::Array);
    }
    let Some(mut rest) = template.as_str() else {
        return Ok(template.clone());
    };
    let mut text = String::new();
    while let Some((prefix, after)) = rest.split_once("{{") {
        let (name, suffix) = after.split_once("}}").ok_or("Unclosed placeholder")?;
        let value = values
            .get(name)
            .ok_or_else(|| format!("Missing or unknown variable {name}"))?;
        if text.is_empty() && prefix.is_empty() && suffix.is_empty() {
            return Ok(value.clone());
        }
        text.push_str(prefix);
        match value {
            Value::String(s) => text.push_str(s),
            _ => text.push_str(&value.to_string()),
        }
        rest = suffix;
    }
    text.push_str(rest);
    Ok(Value::String(text))
}

fn string<'a>(step: &'a Fields, key: &str) -> Result<&'a str> {
    step.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("Expected nonempty {key}"))
}

fn stale(target: &str) -> bool {
    let normalized = target.trim().to_ascii_lowercase();
    let target = normalized
        .strip_prefix("ref=")
        .unwrap_or(&normalized)
        .trim_start_matches('@');
    target
        .strip_prefix('e')
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

fn prepare(step: &Fields, values: &Fields, validating: bool) -> Result<Fields> {
    let action = string(step, "action")?;
    let allowed: &[&str] = match action {
        "click" => &["selector", "force"],
        "fill" => &["selector", "value", "pressEnter"],
        "type" => &["selector", "value", "pressEnter", "delayMs"],
        "press" => &["selector", "key"],
        "select" => &["selector", "value"],
        "check" | "uncheck" | "hover" | "focus" | "text" | "read" => &["selector"],
        "wait" => &["selector", "text", "state"],
        "locate" => &["by", "query", "role", "exact"],
        "scroll" => &["selector", "y", "x", "scrollY"],
        "snapshot" => &["selector", "interactive", "compact", "urls"],
        "evaluate" => &["expression", "code"],
        _ => return Err(format!("Unsupported action {action}")),
    };
    let mut cmd = Fields::new();
    cmd.insert("action".into(), json!(action));
    for (key, raw) in step {
        let key = match key.as_str() {
            "action" | "saveAs" => continue,
            "optional" if raw.is_boolean() => continue,
            "target" => "selector",
            key => key,
        };
        if key != "timeoutMs" && !allowed.contains(&key) {
            return Err(format!("Unexpected field {key} for {action}"));
        }
        if matches!(key, "expression" | "code" | "by" | "state")
            && raw.as_str().is_some_and(|s| s.contains("{{"))
        {
            return Err(format!("{key} must be a literal"));
        }
        let value = render(raw, values)?;
        // Omitted optional numeric/boolean fields retain extension defaults.
        if value.is_null()
            && matches!(
                key,
                "timeoutMs"
                    | "delayMs"
                    | "exact"
                    | "pressEnter"
                    | "force"
                    | "compact"
                    | "interactive"
                    | "urls"
                    | "x"
                    | "y"
                    | "scrollY"
            )
            && raw.is_string()
        {
            continue;
        }
        let valid = match key {
            "timeoutMs" => value.as_u64().is_some_and(|n| n <= 120000),
            "delayMs" => value.as_u64().is_some_and(|n| n <= 10000),
            "force" | "pressEnter" | "exact" | "interactive" | "compact" | "urls" => {
                value.is_boolean()
            }
            "x" | "y" | "scrollY" => value.is_number(),
            "state" => matches!(
                value.as_str(),
                Some("visible" | "hidden" | "attached" | "detached")
            ),
            "value" if action == "select" => {
                value.is_string()
                    || value
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string))
            }
            "value" => value.is_string(),
            _ => value.as_str().is_some_and(|s| !s.trim().is_empty()),
        };
        if !valid {
            return Err(format!("Invalid {key} for {action}"));
        }
        if key == "selector" && validating && stale(value.as_str().unwrap_or_default()) {
            return Err(
                "Use a durable selector or a saved locate result instead of an ephemeral ref"
                    .into(),
            );
        }
        let key = if key == "delayMs" { "delay" } else { key };
        if cmd.insert(key.into(), value).is_some() {
            return Err(format!("Duplicate {key}"));
        }
    }
    match action {
        "click" | "select" | "fill" | "type" | "check" | "uncheck" | "hover" | "focus" => {
            string(&cmd, "selector")?;
            if matches!(action, "select" | "fill" | "type") && !cmd.contains_key("value") {
                return Err("Missing value".into());
            }
        }
        "press" => {
            string(&cmd, "key")?;
            cmd.entry("selector").or_insert(json!("body"));
        }
        "read" if cmd.contains_key("selector") => {
            cmd.insert("action".into(), json!("text"));
        }
        "evaluate" if cmd.contains_key("code") == cmd.contains_key("expression") => {
            return Err("Use exactly one of code or expression".into())
        }
        "scroll" => {
            if let Some(y) = cmd.remove("scrollY") {
                cmd.insert("y".into(), y);
            }
        }
        "locate" => {
            let query = cmd.remove("query").ok_or("Missing query")?;
            let key = match string(&cmd, "by")? {
                "role" if cmd.contains_key("role") => "name",
                "testid" => "testId",
                by @ ("role" | "text" | "title" | "placeholder" | "label" | "alt") => by,
                _ => return Err("Invalid locator strategy".into()),
            };
            cmd.insert(key.to_owned(), query);
            cmd.entry("exact").or_insert(json!(false));
        }
        "snapshot" => {
            cmd.insert("maxChars".into(), json!(79500));
            cmd.entry("interactive").or_insert(json!(false));
        }
        _ => {}
    }
    Ok(cmd)
}

pub(super) fn validate(tool: &Definition) -> Result<()> {
    // Type-check templates before storing, using representative values for
    // variables whose actual values won't exist until the routine runs.
    let mut values: Fields = tool
        .params
        .iter()
        .map(|(name, p)| {
            let sample = match p.kind.as_str() {
                "string" => json!("sample"),
                "boolean" => json!(true),
                _ => json!(1),
            };
            (name.clone(), p.default.clone().unwrap_or(sample))
        })
        .collect();
    for (index, step) in tool.steps.iter().chain(&tool.output).enumerate() {
        prepare(step, &values, true).map_err(|e| format!("Step {}: {e}", index + 1))?;
        if let Some(value) = step.get("saveAs") {
            let name = value
                .as_str()
                .filter(|s| identifier(s))
                .ok_or("Invalid saveAs")?;
            if values.insert(name.into(), json!("result")).is_some() {
                return Err(format!("Duplicate variable {name}"));
            }
        }
    }
    Ok(())
}

// Resolve the extension's bound/active tab once and pin its ID. Re-check
// scope before each subsequent action, including after navigation or Enter.
async fn checked_url(
    peer: &PeerClient,
    tool: &Definition,
    id: Option<i64>,
) -> Result<(i64, String)> {
    let (tab, raw) = current(peer, id).await?;
    if !Url::parse(&raw).is_ok_and(|url| tool.matches(&url)) {
        return Err(format!("{} does not match current URL {raw}", tool.name));
    }
    Ok((tab, raw))
}

async fn execute(peer: &PeerClient, tool: &Definition, tab: i64, mut cmd: Fields) -> Result<Value> {
    let enter = cmd.remove("pressEnter") == Some(json!(true));
    let selector = cmd.get("selector").cloned();
    let timeout = cmd
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or(30000);
    let action = string(&cmd, "action")?.to_owned();
    let reply = peer
        .command(Value::Object(cmd), Some(tab), timeout + 5000)
        .await
        .map_err(|e| e.message)?;
    if enter {
        checked_url(peer, tool, Some(tab)).await?;
        peer.command(
            json!({"action":"press","key":"Enter","selector":selector}),
            Some(tab),
            timeout + 5000,
        )
        .await
        .map_err(|e| e.message)?;
    }
    match action.as_str() {
        "locate" => {
            let reference = normalize_ref(&reply["ref"]);
            if reference.is_empty() {
                return Err("No matching element".into());
            }
            Ok(json!(reference))
        }
        "snapshot" => Ok(json!(format_snapshot(&reply))),
        "read" => Ok(reply["markdown"].clone()),
        "text" => Ok(reply["text"].clone()),
        "evaluate" => Ok(reply["result"].clone()),
        _ => Ok(reply),
    }
}

pub(super) async fn run(
    peer: &PeerClient,
    id: Option<i64>,
    tool: &Definition,
    mut values: Fields,
) -> Result<String> {
    if let Some(key) = values.keys().find(|k| !tool.params.contains_key(*k)) {
        return Err(format!("Unknown parameter {key}"));
    }
    for (name, param) in &tool.params {
        if let Some(value) = values.get(name) {
            if !param.accepts(value) {
                return Err(format!("Expected {} for {name}", param.kind));
            }
            continue;
        }
        let value = match &param.default {
            Some(default) => default.clone(),
            None if param.required => return Err(format!("Missing required parameter {name}")),
            None if param.kind == "string" => json!(""),
            None => Value::Null,
        };
        values.insert(name.clone(), value);
    }
    let mut last = Value::Null;
    let mut pinned = id;
    for (index, step) in tool.steps.iter().chain(&tool.output).enumerate() {
        let action = string(step, "action")?;
        let target = ["selector", "target", "query", "text"]
            .iter()
            .find_map(|k| step.get(*k).and_then(Value::as_str))
            .unwrap_or("(page)");
        let context = format!("Step {} ({action} {target})", index + 1);
        let (tab, url) = checked_url(peer, tool, pinned)
            .await
            .map_err(|e| format!("{context}: {e}"))?;
        pinned = Some(tab);
        let result = match prepare(step, &values, false) {
            Ok(cmd) => execute(peer, tool, tab, cmd).await,
            Err(e) => Err(e),
        };
        match result {
            Ok(value) => {
                if let Some(name) = step.get("saveAs").and_then(Value::as_str) {
                    values.insert(name.into(), value.clone());
                }
                last = value;
            }
            Err(_) if step.get("optional") == Some(&Value::Bool(true)) => continue,
            Err(e) => {
                let now = current(peer, pinned)
                    .await
                    .map(|(_, url)| url)
                    .unwrap_or(url);
                return Err(format!("{context} at {now}: {e}"));
            }
        }
    }
    Ok(match last {
        Value::String(text) => text,
        other => other.to_string(),
    })
}
