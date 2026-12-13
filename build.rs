//! Embed only the reviewed site-tools/<hostname>/*.json files. No directory
//! from the developer's home or local override environment enters a build.
use std::{env, fs, path::Path};

fn main() {
    let root = Path::new("site-tools");
    println!("cargo:rerun-if-changed=site-tools");
    let mut paths = Vec::new();
    for host in fs::read_dir(root).expect("read site-tools/") {
        let host = host.unwrap();
        let kind = host.file_type().unwrap();
        assert!(!kind.is_symlink(), "Refusing symlink {:?}", host.path());
        if !kind.is_dir() {
            assert!(
                host.path().extension().is_none_or(|x| x != "json"),
                "Move {:?} under a hostname directory",
                host.path()
            );
            continue;
        }
        for entry in fs::read_dir(host.path()).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.extension().is_some_and(|x| x == "json") {
                assert!(
                    entry.file_type().unwrap().is_file(),
                    "Expected regular file {path:?}"
                );
                paths.push(
                    path.strip_prefix(root)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .to_owned(),
                );
            }
        }
    }
    paths.sort();
    let mut table = String::from("&[\n");
    for path in paths {
        let file = format!("/site-tools/{path}");
        table.push_str(&format!(
            "    ({path:?}, include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), {file:?}))),\n"
        ));
    }
    table.push_str("]\n");
    fs::write(
        Path::new(&env::var_os("OUT_DIR").unwrap()).join("site_tools.rs"),
        table,
    )
    .unwrap();
}
