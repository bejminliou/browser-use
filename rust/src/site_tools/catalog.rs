//! Immutable bundled catalogs and mutable local files share one validator.
//! Local files are read anew on each call. Ignore broken files for unrelated
//! lookups, but never guess between competing definitions or overwrite debris.
use super::{identifier, parse_pattern, Definition, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use url::Url;

const EMBEDDED: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/site_tools.rs"));

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    tools: Vec<Definition>,
}

pub(super) fn validate_location(tool: &Definition, file: &str) -> Result<()> {
    let (host, name) = file
        .split_once('/')
        .ok_or("Use <hostname>/<filename>.json")?;
    if !filename(name) {
        return Err("Use <hostname>/<filename>.json".into());
    }
    for pattern in &tool.patterns {
        if parse_pattern(pattern)?.host_str() != Some(host) {
            return Err(format!(
                "{} must match hostname {host} in {file}",
                tool.name
            ));
        }
    }
    Ok(())
}

fn filename(name: &str) -> bool {
    name.ends_with(".json")
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn parse(contents: &str, shared: Option<&str>) -> Result<Catalog> {
    let catalog: Catalog = serde_json::from_str(contents).map_err(|e| e.to_string())?;
    if catalog.tools.is_empty() {
        return Err("No tools in file".into());
    }
    for tool in &catalog.tools {
        tool.validate().map_err(|e| format!("{}: {e}", tool.name))?;
        if let Some(file) = shared {
            validate_location(tool, file)?;
        }
    }
    Ok(catalog)
}

type Bundled = BTreeMap<String, (&'static str, Definition)>;

fn build_index(entries: &[(&'static str, &str)]) -> Result<Bundled> {
    let mut index = Bundled::new();
    for &(file, json) in entries {
        let catalog = parse(json, Some(file)).map_err(|e| format!("site-tools/{file}: {e}"))?;
        for tool in catalog.tools {
            if let Some((first, previous)) = index.insert(tool.name.clone(), (file, tool)) {
                return Err(format!(
                    "Duplicate bundled tool {} in {first} and {file}",
                    previous.name
                ));
            }
        }
    }
    Ok(index)
}

fn bundled() -> Result<&'static Bundled> {
    static INDEX: OnceLock<Result<Bundled>> = OnceLock::new();
    INDEX
        .get_or_init(|| build_index(EMBEDDED))
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Default)]
pub(super) struct Library {
    files: BTreeMap<PathBuf, Catalog>,
    duplicates: BTreeSet<String>,
    issues: Vec<String>,
}

#[derive(Serialize)]
pub(super) struct Entry<'a> {
    source: &'static str,
    file: &'a str,
    pub tool: &'a Definition,
}

impl Library {
    pub(super) fn load(dir: &Path) -> Result<Self> {
        let mut lib = Self::default();
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(lib),
            Err(e) => return Err(e.to_string()),
        };
        let mut names = BTreeMap::new();
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let read = || -> Result<Catalog> {
                if !entry.file_type().map_err(|e| e.to_string())?.is_file()
                    || entry.file_name().to_str().is_none()
                {
                    return Err("Expected a regular JSON file with a UTF-8 filename".into());
                }
                parse(&fs::read_to_string(&path).map_err(|e| e.to_string())?, None)
            };
            match read() {
                Ok(catalog) => {
                    for tool in &catalog.tools {
                        if let Some(first) = names.insert(tool.name.clone(), path.clone()) {
                            lib.duplicates.insert(tool.name.clone());
                            lib.issues.push(format!(
                                "Duplicate local tool {} in {} and {}",
                                tool.name,
                                first.display(),
                                path.display()
                            ));
                        }
                    }
                    lib.files.insert(path, catalog);
                }
                Err(e) => lib.issues.push(format!("{}: {e}", path.display())),
            }
        }
        lib.issues.sort();
        Ok(lib)
    }

    fn entries(&self) -> Result<BTreeMap<&str, Entry<'_>>> {
        let mut result = BTreeMap::new();
        for (name, (file, tool)) in bundled()? {
            result.insert(
                name.as_str(),
                Entry {
                    source: "bundled",
                    file,
                    tool,
                },
            );
        }
        for (path, catalog) in &self.files {
            let file = path.file_name().unwrap().to_str().unwrap();
            for tool in &catalog.tools {
                result.insert(
                    &tool.name,
                    Entry {
                        source: "local",
                        file,
                        tool,
                    },
                );
            }
        }
        for name in &self.duplicates {
            result.remove(name.as_str());
        }
        Ok(result)
    }

    fn unambiguous(&self, name: &str) -> Result<()> {
        if self.duplicates.contains(name) {
            return Err(format!(
                "Ambiguous site tool {name}. Check duplicate local definitions with catalog."
            ));
        }
        Ok(())
    }

    pub(super) fn find(&self, name: &str) -> Result<Entry<'_>> {
        self.unambiguous(name)?;
        self.entries()?.remove(name).ok_or_else(|| {
            if self.issues.is_empty() {
                format!("Unknown site tool {name}")
            } else {
                format!("Unknown site tool {name}. Run catalog for file errors.")
            }
        })
    }

    pub(super) fn check(&self) -> Result<String> {
        let bundled_count = bundled()?.len();
        if !self.issues.is_empty() {
            return Err(self.issues.join("\n"));
        }
        let local: usize = self.files.values().map(|f| f.tools.len()).sum();
        Ok(format!(
            "Validated {bundled_count} bundled and {local} local site tools."
        ))
    }

    pub(super) fn listing(&self, raw: Option<&str>) -> Result<String> {
        let url = raw
            .map(Url::parse)
            .transpose()
            .map_err(|e| format!("Invalid URL: {e}"))?;
        let mut lines = Vec::new();
        for Entry { source, file, tool } in self.entries()?.into_values() {
            if let Some(url) = &url {
                if !tool.matches(url) {
                    continue;
                }
                if lines.is_empty() {
                    lines.push("Site tools available (run with browser_site_tool):".into());
                }
                lines.push(format!("{} [{source}]", tool.summary()));
            } else {
                lines.push(format!(
                    "{} [{source}: {file}] {}",
                    tool.summary(),
                    tool.patterns.join(", ")
                ));
            }
        }
        if url.is_none() {
            lines.extend(self.issues.iter().map(|s| format!("Warning: {s}")));
            if lines.is_empty() {
                lines.push("No site tools.".into());
            }
        }
        Ok(lines.join("\n"))
    }
}

pub(super) fn edit(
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
    let mut library = Library::load(dir)?;
    library.unambiguous(name)?;
    let bundled_name = bundled()?.contains_key(name);
    let library = &mut library.files;
    let current = library
        .iter()
        .find(|(_, c)| c.tools.iter().any(|t| t.name == name))
        .map(|(path, _)| path.clone());
    let path = if let Some(file) = file {
        if !filename(file) {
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
            if bundled_name {
                return Err(format!(
                    "{name} is bundled and read-only. Save a local override to customize it."
                ));
            }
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
    let note = match (bundled_name, verb) {
        (true, "Saved") => " Overrides the bundled definition.",
        (true, _) => " The bundled definition is active again.",
        _ => "",
    };
    Ok(format!("{verb} site tool {name}.{note}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_files_validate_scope_and_uniqueness() {
        let json = r#"{"tools":[{"name":"test","description":"Read","match":["https://site.test/*"],"steps":[{"action":"read"}]}]}"#;
        assert!(build_index(&[("site.test/one.json", json)]).is_ok());
        for path in [
            "evil.site.test/one.json",
            "site.test/../one.json",
            "one.json",
        ] {
            assert!(build_index(&[(path, json)]).is_err());
        }
        assert!(
            build_index(&[("site.test/one.json", json), ("site.test/two.json", json)]).is_err()
        );
        assert!(build_index(&[("site.test/one.json", &json.replace("read", "unknown"))]).is_err());
    }
}
