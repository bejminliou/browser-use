//! Isolated process, one local directory and an authenticated fake extension.
mod common;
use browser_use::{peer::PeerClient, tools::call_tool};
use common::{test_secret, FakeReply, TestServer};
use serde_json::{json, Value};
use std::fs;

// The two in-process tests share the catalog directory override.
static CATALOG_ENV: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn call(peer: &PeerClient, args: Value) -> Result<String, String> {
    call_tool(peer, "browser_site_tool", args)
        .await
        .map(|v| v.content[0]["text"].as_str().unwrap().to_owned())
        .map_err(|e| e.0)
}

#[tokio::test]
async fn author_discover_run_and_remove_routines() {
    let _catalog_env = CATALOG_ENV.lock().await;
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("BROWSER_USE_SITE_TOOLS_DIR", dir.path());
    let mut server = TestServer::start().await;
    let peer = PeerClient::new(server.port, test_secret());
    let url = "https://example.test/watch?v=1";
    server.extension.set_handler(move |msg| {
        let cmd = &msg["cmd"];
        let reply = match cmd["action"].as_str().unwrap() {
            "url" => json!({"tabId":7,"url":url}),
            "navigate" => json!({"url":url,"status":"complete"}),
            "snapshot" => json!({"url":url,"tree":"x".repeat(18000)}),
            "locate" => json!({"ref":"e43"}),
            "text" => json!({"text":"The answer"}),
            "click" if cmd["selector"] == "#missing" => {
                return FakeReply::Err("Missing button".into())
            }
            _ => json!({"ok":true}),
        };
        FakeReply::Ok(reply)
    });
    let mut tool = json!({
        "name":"ask_ai","description":"Ask about the current video.",
        "match":["https://example.test/watch*"],
        "params":{"prompt":{"type":"string","required":true},"delay":{"type":"integer","default":37}},
        "steps":[
            {"action":"click","target":"#missing","optional":true},
            {"action":"locate","by":"role","role":"button","query":"Ask","saveAs":"askBtn"},
            {"action":"click","target":"{{askBtn}}"},
            {"action":"type","target":"textarea","value":"{{prompt}}","delayMs":"{{delay}}","pressEnter":true},
            {"action":"wait","selector":"#ready","timeoutMs":5000}
        ],
        "output":{"action":"read","selector":"#answer"}
    });
    let inline = json!({
        "name":"preview","description":"Check a selector.",
        "match":["https://example.test/watch*"],
        "steps":[{"action":"text","target":"#answer"}]
    });
    assert!(call(
        &peer,
        json!({"action":"validate","tool":inline,"file":"example.test/page.json"})
    )
    .await
    .is_ok());
    assert!(call(
        &peer,
        json!({"action":"validate","tool":inline,"file":"other.test/page.json"})
    )
    .await
    .is_err());
    let preview = call(&peer, json!({"action":"test","tool":inline,"tabId":7}))
        .await
        .unwrap();
    assert_eq!(preview, "The answer");
    assert_eq!(
        server.extension.next_command().await["cmd"]["action"],
        "url"
    );
    assert_eq!(
        server.extension.next_command().await["cmd"]["selector"],
        "#answer"
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    // A file undergoing hand edits must not prevent running valid siblings.
    fs::write(dir.path().join("broken.json"), "{").unwrap();
    assert!(call(&peer, json!({"action":"catalog"}))
        .await
        .unwrap()
        .contains("broken.json"));
    assert!(call(&peer, json!({"action":"check"}))
        .await
        .unwrap_err()
        .contains("broken.json"));
    assert!(call(
        &peer,
        json!({"action":"save","tool":inline,"file":"broken.json"})
    )
    .await
    .is_err());
    assert_eq!(
        fs::read_to_string(dir.path().join("broken.json")).unwrap(),
        "{"
    );
    let duplicate = json!({"tools":[inline]}).to_string();
    for file in ["a.json", "b.json"] {
        fs::write(dir.path().join(file), &duplicate).unwrap();
    }
    assert!(call(&peer, json!({"action":"inspect","name":"preview"}))
        .await
        .unwrap_err()
        .contains("Ambiguous"));
    assert!(call(&peer, json!({"action":"run","name":"preview"}))
        .await
        .unwrap_err()
        .contains("Ambiguous"));

    let save = |t: &Value| json!({"action":"save","tool":t,"file":"video.json"});
    for bad in [
        json!({"action":"click","target":"@e1"}),
        json!({"action":"click","target":"ref=e2"}),
        json!({"action":"click","target":"@E3"}),
        json!({"action":"tab_close"}),
        json!({"action":"click","target":"{{unknown}}"}),
        json!({"action":"evaluate","code":"{{prompt}}"}),
    ] {
        let mut invalid = tool.clone();
        invalid["steps"] = json!([bad]);
        assert!(call(&peer, save(&invalid)).await.is_err());
    }
    assert!(call(
        &peer,
        json!({"action":"save","tool":tool,"file":"../escape.json"})
    )
    .await
    .is_err());
    let mut invalid = tool.clone();
    invalid["match"] = json!(["https://example.test*"]);
    assert!(call(&peer, save(&invalid)).await.is_err());
    call(&peer, save(&tool)).await.unwrap();
    let mut second = tool.clone();
    second["name"] = json!("second");
    call(&peer, save(&second)).await.unwrap();
    for other in [
        "http://example.test/watch",
        "https://example.test.evil/watch",
        "https://example.test@evil.test/watch",
        "https://example.test:8080/watch",
        "https://example.test/other",
    ] {
        assert_eq!(
            call(&peer, json!({"action":"list","url":other}))
                .await
                .unwrap(),
            "No matching site tools."
        );
    }
    for (name, args) in [
        (
            "browser_navigate",
            json!({"action":"goto","url":"https://example.test/"}),
        ),
        ("browser_snapshot", json!({})),
    ] {
        let result = call_tool(&peer, name, args).await.unwrap();
        assert!(result.content[0]["text"]
            .as_str()
            .unwrap()
            .contains("ask_ai(delay?: integer, prompt: string)"));
        server.extension.next_command().await;
    }
    for args in [
        json!({}),
        json!({"prompt":42}),
        json!({"prompt":"Hi","delay":"42"}),
    ] {
        assert!(
            call(&peer, json!({"action":"run","name":"ask_ai","args":args}))
                .await
                .is_err()
        );
    }
    let prompt = "exactly \"{{askBtn}}\"\n";
    let run = json!({"action":"run","name":"ask_ai","args":{"prompt":prompt}});
    assert_eq!(call(&peer, run.clone()).await.unwrap(), "The answer");
    for expected in [
        json!({"action":"click","selector":"#missing"}),
        json!({"action":"locate","role":"button","by":"role","name":"Ask","exact":false}),
        json!({"action":"click","selector":"@e43"}),
        json!({"action":"type","selector":"textarea","value":prompt,"delay":37}),
        json!({"action":"press","selector":"textarea","key":"Enter"}),
        json!({"action":"wait","selector":"#ready","timeoutMs":5000}),
        json!({"action":"text","selector":"#answer"}),
    ] {
        assert_eq!(
            server.extension.next_command().await["cmd"]["action"],
            "url"
        );
        let command = server.extension.next_command().await;
        assert_eq!(command["tabId"], 7);
        assert_eq!(command["cmd"], expected);
    }
    for file in ["a.json", "b.json", "broken.json"] {
        fs::remove_file(dir.path().join(file)).unwrap();
    }
    assert!(call(&peer, json!({"action":"check"}))
        .await
        .unwrap()
        .contains("2 local"));

    tool["steps"][0]["optional"] = json!(false);
    call(&peer, json!({"action":"save","tool":tool}))
        .await
        .unwrap();
    let error = call(&peer, run.clone()).await.unwrap_err();
    assert!(
        error.contains("Step 1 (click #missing)") && error.contains(url),
        "{error}"
    );
    server
        .extension
        .set_fixed_result(json!({"url":"https://evil.test/","tabId":7}));
    assert!(call(&peer, run)
        .await
        .unwrap_err()
        .contains("does not match"));
    call(&peer, json!({"action":"delete","name":"ask_ai"}))
        .await
        .unwrap();
    let remaining = call(&peer, json!({"action":"list","url":url}))
        .await
        .unwrap();
    assert!(remaining.contains("second") && !remaining.contains("ask_ai"));
    call(&peer, json!({"action":"delete","name":"second"}))
        .await
        .unwrap();
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    peer.close().await;
    server.stop().await;
}

#[tokio::test]
async fn cli_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let mut server = TestServer::start().await;
    let port = server.port;
    let folder = dir.path().to_owned();
    server
        .extension
        .set_handler(|msg| match msg["cmd"]["action"].as_str() {
            Some("url") => FakeReply::Ok(json!({"url":"https://example.test/","tabId":88})),
            _ => FakeReply::Ok(json!({"text":"CLI answer"})),
        });
    tokio::task::spawn_blocking(move||{
        let invoke=|args:&[&str]| {
            let output=std::process::Command::new(env!("CARGO_BIN_EXE_browser-use"))
                .arg("site-tool").args(args)
                .env("BROWSER_USE_SITE_TOOLS_DIR",&folder)
                .env("BROWSER_USE_SECRET",test_secret())
                .env("BROWSER_USE_PORT",port.to_string())
                .output().unwrap();
            assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        let tool=json!({"name":"answer","description":"Read the answer.","match":["https://example.test/*"],"steps":[{"action":"text","selector":"main"}]});
        invoke(&["save",&tool.to_string(),"answers.json"]);
        assert!(invoke(&["list","https://example.test/"]).contains("answer()"));
        assert_eq!(invoke(&["run","answer","{}","--tab","88"]),"CLI answer\n");
        invoke(&["delete","answer"]);
        assert!(!folder.join("answers.json").exists());
    }).await.unwrap();
    for _ in 0..2 {
        assert_eq!(server.extension.next_command().await["tabId"], 88);
    }
    server.stop().await;
}

// Exercise package behavior without a checkout, hub, profile or home library.
#[test]
fn distributed_catalog_and_private_overrides() {
    let dir = tempfile::tempdir().unwrap();
    let invoke = |args: Value| {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new(env!("CARGO_BIN_EXE_browser-use"))
            .current_dir(dir.path())
            .arg("mcp")
            .env("BROWSER_USE_SITE_TOOLS_DIR", dir.path())
            .env("BROWSER_USE_SECRET", test_secret())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let request = json!({
            "jsonrpc":"2.0", "id":1, "method":"tools/call",
            "params":{"name":"browser_site_tool","arguments":args}
        });
        writeln!(child.stdin.take().unwrap(), "{request}").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let response: Value = serde_json::from_slice(&output.stdout).unwrap();
        let result = &response["result"];
        let text = result["content"][0]["text"].as_str().unwrap().to_owned();
        if result["isError"] == true {
            Err(text)
        } else {
            Ok(text)
        }
    };
    assert_eq!(
        invoke(json!({"action":"guide"})).unwrap(),
        include_str!("../../site-tools/GUIDE.md")
    );
    let name = "youtube_watch_summary";
    let url = "https://www.youtube.com/watch?v=fixture";
    let inspect = || -> Value {
        serde_json::from_str(&invoke(json!({"action":"inspect","name":name})).unwrap()).unwrap()
    };
    assert!(invoke(json!({"action":"check"}))
        .unwrap()
        .contains("0 local"));
    assert!(invoke(json!({"action":"catalog"}))
        .unwrap()
        .contains("www.youtube.com/watch.json"));
    let shared = inspect();
    assert_eq!(shared["source"], "bundled");
    assert_eq!(shared["file"], "www.youtube.com/watch.json");
    assert_eq!(shared["tool"]["name"], name);
    let list = || invoke(json!({"action":"list","url":url})).unwrap();
    assert!(list().contains(name));
    assert!(invoke(json!({"action":"delete","name":name}))
        .unwrap_err()
        .contains("read-only"));
    let mut custom = shared["tool"].clone();
    custom["description"] = json!("My personal summary.");
    invoke(json!({"action":"save","tool":custom,"file":"personal.json"})).unwrap();
    assert_eq!(inspect()["source"], "local");
    assert_eq!(inspect()["file"], "personal.json");
    assert_eq!(list().matches(name).count(), 1);
    assert!(list().contains("My personal summary. [local]"));
    invoke(json!({"action":"delete","name":name})).unwrap();
    assert_eq!(inspect(), shared);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn promote_offline_without_overwriting_or_crossing_host_boundaries() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let run = |args: &[&str]| {
        std::process::Command::new(env!("CARGO_BIN_EXE_browser-use"))
            .current_dir(dir)
            .env("HOME", dir)
            .env_remove("BROWSER_USE_SECRET")
            .env("BROWSER_USE_SITE_TOOLS_DIR", dir.join("personal"))
            .arg("site-tool")
            .args(args)
            .output()
            .unwrap()
            .status
            .success()
    };
    let tool = json!({"name":"help_heading","description":"Read a heading.",
        "match":["https://help.example.com/*"],"steps":[{"action":"text","selector":"h1"}]});
    fs::write(dir.join("draft.json"), tool.to_string()).unwrap();
    assert!(run(&["save", "@draft.json"]));
    let promote = ["promote", "help_heading", "help.example.com/heading.json"];
    assert!(!run(&promote));
    fs::create_dir(dir.join("site-tools")).unwrap();
    fs::write(dir.join("site-tools/GUIDE.md"), "").unwrap();
    fs::write(dir.join("Cargo.toml"), "").unwrap();
    for bad in [
        "other.example.com/heading.json",
        "help.example.com/../escape.json",
        "../escape.json",
    ] {
        assert!(!run(&["promote", "help_heading", bad]));
    }
    assert!(run(&promote));
    let published = dir.join("site-tools/help.example.com/heading.json");
    let catalog: Value = serde_json::from_slice(&fs::read(&published).unwrap()).unwrap();
    assert_eq!(catalog["tools"][0]["name"], "help_heading");
    assert!(run(&[
        "validate",
        "@site-tools/help.example.com/heading.json",
        promote[2]
    ]));
    fs::write(&published, "keep").unwrap();
    assert!(!run(&promote));
    assert_eq!(fs::read_to_string(published).unwrap(), "keep");
    assert!(!dir.join(".browser-use/secret").exists());
}

#[tokio::test]
async fn youtube_ask_and_transcript_bundled_catalog_checks() {
    let _catalog_env = CATALOG_ENV.lock().await;
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("BROWSER_USE_SITE_TOOLS_DIR", dir.path());
    let server = TestServer::start().await;
    let peer = PeerClient::new(server.port, test_secret());
    server.extension.set_handler(|msg| {
        if msg["cmd"]["action"] == "url" {
            return FakeReply::Ok(
                json!({"tabId": 9, "url": "https://www.youtube.com/results?search_query=test"}),
            );
        }
        FakeReply::Ok(json!({"ok": true}))
    });

    for (name, file) in [
        ("youtube_ask_video", "www.youtube.com/ask.json"),
        (
            "youtube_video_transcript",
            "www.youtube.com/transcript.json",
        ),
    ] {
        let info: Value = serde_json::from_str(
            &call(&peer, json!({"action": "inspect", "name": name}))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(info["source"], "bundled");
        assert_eq!(info["file"], file);
        let listed = call(
            &peer,
            json!({"action": "list", "url": "https://www.youtube.com/watch?v=fixture"}),
        )
        .await
        .unwrap();
        assert!(listed.contains(name));
    }

    let missing_q = call(
        &peer,
        json!({"action": "run", "name": "youtube_ask_video", "tabId": 9}),
    )
    .await
    .unwrap_err();
    assert!(missing_q.contains("Missing required parameter question"));

    let wrong_route = call(
        &peer,
        json!({"action": "run", "name": "youtube_ask_video", "tabId": 9, "args": {"question": "What?"}}),
    )
    .await
    .unwrap_err();
    assert!(wrong_route.contains("does not match current URL"));

    let wrong_transcript_route = call(
        &peer,
        json!({"action": "run", "name": "youtube_video_transcript", "tabId": 9}),
    )
    .await
    .unwrap_err();
    assert!(wrong_transcript_route.contains("does not match current URL"));
}
