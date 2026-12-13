//! Opt-in end-to-end check with an isolated web-ext profile, temporary
//! extension pairing and two local origins. All browser actions use MCP.
use super::*;
use std::fs;
use std::os::unix::process::CommandExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn serve(page: String) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let body = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",page.len(),page);
            tokio::spawn(async move {
                let _ = stream.read(&mut [0; 4096]).await;
                let _ = stream.write_all(body.as_bytes()).await;
            });
        }
    });
    url
}

struct Profile(Child);
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", "--", &format!("-{}", self.0.id())])
            .status();
        let _ = self.0.wait();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs Firefox and web-ext"]
async fn firefox_roundtrip() {
    let dir = tempfile::tempdir_in("/private/tmp").unwrap();
    let src = dir.path().join("addon");
    let secret = format!("{:032x}", rand::random::<u128>());
    let (hub, port) = common::start_hub_with_secret(&secret).await;
    let child = serve(
        r#"<!doctype html>
        <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline'">
        <title>Child</title><p>Inside iframe</p>
        <input aria-label="Nickname" id="nickname">
        <button onclick="this.textContent='Saved'">Confirm</button>"#
            .into(),
    )
    .await;
    let url = serve(format!(
        r#"<!doctype html>
        <script>document.documentElement.dataset.early = window.fixtureRuns || 0</script>
        <title>Parent</title><h1>Top</h1>
        <label id="picker">Upload<input type="file" hidden multiple
            oninput="document.body.dataset.input=1"
            onchange="document.body.dataset.count=this.files.length"></label>
        <iframe width="550" height="300" src="{child}"></iframe>"#
    ))
    .await;
    let scripts = dir.path().join("userscripts");
    fs::create_dir_all(scripts.join("127.0.0.1")).unwrap();
    fs::write(
        scripts.join("127.0.0.1/early.user.js"),
        format!(
            r#"// ==UserScript==
// @name Early injection
// @match {url}*
// @run-at document-start
// ==/UserScript==
window.fixtureRuns = (window.fixtureRuns || 0) + 1;"#
        ),
    )
    .unwrap();
    assert!(Command::new("node")
        .args(["extension/scripts/userscripts.mjs", "stage"])
        .arg(&src)
        .arg("--personal")
        .env("BROWSER_USE_USERSCRIPTS_DIR", scripts)
        .status()
        .unwrap()
        .success());
    let managed = dir
        .path()
        .join("Library/Application Support/Mozilla/ManagedStorage");
    fs::create_dir_all(&managed).unwrap();
    let settings = json!({
        "name":"browser-use@local","description":"Browser Use pairing","type":"storage",
        "data":{"pairing":{"port":port,"secret":secret,"expires":4102444800000u64}}
    });
    fs::write(managed.join("browser-use@local.json"), settings.to_string()).unwrap();
    let mut browser = Profile(
        Command::new("web-ext")
            .args([
                "run",
                "--args=-headless",
                "--no-input",
                "--no-reload",
                "--source-dir",
            ])
            .arg(&src)
            .arg("--firefox")
            .arg(
                std::env::var("FIREFOX_BIN")
                    .unwrap_or_else(|_| "/Applications/Firefox.app/Contents/MacOS/firefox".into()),
            )
            .env("TMPDIR", dir.path().canonicalize().unwrap())
            .env("HOME", dir.path())
            .env("CFFIXED_USER_HOME", dir.path())
            .env("MOZ_HEADLESS", "1")
            .process_group(0)
            .spawn()
            .unwrap(),
    );
    for _ in 0..150 {
        if hub.is_extension_connected() {
            break;
        }
        assert!(browser.0.try_wait().unwrap().is_none());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(hub.is_extension_connected(), "addon not connected");
    let mut client = McpClient::spawn(port, &secret);
    client.initialize();
    let mut call = |name: &str, args: Value| {
        let result = client.call_tool(name, args);
        assert_ne!(result["isError"], true, "{name}: {}", text_of(&result));
        if name == "browser_screenshot" {
            assert!(!image_of(&result)["data"].as_str().unwrap().is_empty());
        }
        let text = text_of(&result);
        eprintln!("{name}: {text}");
        text
    };
    let mut open = || {
        let text = call(
            "browser_tabs",
            json!({"action":"new","url":url,"active":false}),
        );
        text.split_once('[')
            .unwrap()
            .1
            .split_once(']')
            .unwrap()
            .0
            .parse::<u64>()
            .unwrap()
    };
    let first = open();
    let second = open();
    let early = json!({"tabId": first, "action":"evaluate",
        "expression":"document.documentElement.dataset.early + ':' + window.fixtureRuns"});
    assert!(call("browser_snapshot", json!({"tabId":first})).contains("Top"));
    assert!(call("browser_eval_and_network", early.clone()).contains("1:1"));
    call(
        "browser_navigate",
        json!({"action":"goto","tabId":second,"url":child}),
    );
    assert!(call("browser_snapshot", json!({"tabId":second})).contains("Title: Child"));
    assert!(call(
        "browser_eval_and_network",
        json!({"tabId":second,"action":"evaluate",
        "expression":"typeof window.fixtureRuns"})
    )
    .contains("undefined"));
    call(
        "browser_site_tool",
        json!({"action":"save","tool":{
            "name":"save_profile","description":"Save the test profile.","match":[url],
            "steps":[
                {"action":"locate","by":"role","role":"button","query":"Confirm","saveAs":"button"},
                {"action":"click","target":"{{button}}"},
                {"action":"wait","text":"Saved","timeoutMs":3000}
            ],"output":{"action":"read"}
        }}),
    );
    assert!(
        call("browser_site_tool", json!({"action":"list","tabId":first})).contains("save_profile")
    );
    assert!(
        call("browser_navigate", json!({"action":"reload","tabId":first})).contains("save_profile")
    );
    assert!(call("browser_eval_and_network", early).contains("1:1"));
    let snap = call("browser_snapshot", json!({"tabId":first}));
    assert!(snap.contains("Nickname") && snap.contains("save_profile"));
    assert!(call(
        "browser_snapshot",
        json!({"tabId":first,"selector":"iframe"})
    )
    .contains("Confirm"));
    let frame = snap
        .split_once("frameId=")
        .unwrap()
        .1
        .split(']')
        .next()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    call(
        "browser_wait",
        json!({"tabId":first,"selector":"#nickname","timeoutMs":2000}),
    );
    let located = call(
        "browser_locate",
        json!({"tabId":first,"by":"label","query":"Nickname"}),
    );
    let target = format!(
        "@e{}",
        located
            .split_once("@e")
            .unwrap()
            .1
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
    );
    call(
        "browser_fill",
        json!({"tabId":first,"target":target,"value":"Blue"}),
    );
    assert!(call(
        "browser_eval_and_network",
        json!({"tabId":first,"action":"evaluate","frameId":frame,
        "expression":"typeof window.fixtureRuns"})
    )
    .contains("undefined"));
    assert!(call("browser_eval_and_network",json!({"tabId":first,"action":"evaluate","frameId":frame,"expression":"document.querySelector('input').value"})).contains("Blue"));
    assert!(call("browser_read", json!({"tabId":first})).contains("Inside iframe"));
    assert!(call(
        "browser_screenshot",
        json!({"tabId":first,"selector":target})
    )
    .contains(&target));
    assert!(call(
        "browser_site_tool",
        json!({"action":"run","tabId":first,"name":"save_profile"})
    )
    .contains("Saved"));
    call(
        "browser_site_tool",
        json!({"action":"delete","name":"save_profile"}),
    );
    let path = dir.path().join("example.txt");
    fs::write(&path, "sample").unwrap();
    call(
        "browser_upload",
        json!({"tabId":first,"target":"#picker","paths":[path,path]}),
    );
    let files = call(
        "browser_eval_and_network",
        json!({
            "tabId":first, "action":"evaluate",
            "expression":"[document.body.dataset.input,document.body.dataset.count,await document.querySelector('input').files[0].text()].join(':')"
        }),
    );
    assert!(files.contains("1:2:sample"));
    assert!(call(
        "browser_tabs",
        json!({"action":"close","tabIds":[first,second]})
    )
    .contains("Closed 2 tabs"));
    hub.stop().await;
}
