use open_notebook_core::store;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::Write,
    process::{Command, Stdio},
};

#[test]
fn newline_delimited_client_initializes_and_calls_a_tool() {
    let data_dir = tempfile::tempdir().unwrap();
    let db = Connection::open(data_dir.path().join("notebook.sqlite3")).unwrap();
    store::initialize(&db).unwrap();
    let notebook = store::create_notebook(&db, "样本笔记本", "").unwrap();
    // T22-B: a stdio session runs as a registered connected app. The row is
    // written here directly so the framing regression needs no HTTP server.
    let connector = "stdio-regression-connector";
    let token = "stdio-regression-token-000000000000";
    let hash = format!("{:x}", Sha256::digest(token.as_bytes()));
    db.execute(
        "INSERT INTO connected_apps(id, name, token_hash, scope_json, created_at) VALUES(?1, '回归连接', ?2, ?3, '2026-01-01T00:00:00Z')",
        params![connector, hash, json!([notebook["id"]]).to_string()],
    )
    .unwrap();
    drop(db);

    let mut server = Command::new(env!("CARGO_BIN_EXE_open-notebook-core"))
        .args(["--mcp", "--data-dir"])
        .arg(data_dir.path())
        .args(["--connector", connector])
        .env("ON_CONNECTOR_TOKEN", token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let messages = [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2024-11-05","capabilities":{},
            "clientInfo":{"name":"stdio regression","version":"1"}
        }}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_notebooks","arguments":{}}}),
    ];
    {
        let mut input = server.stdin.take().unwrap();
        for message in messages {
            write!(input, "{message}\r\n").unwrap();
        }
    }

    let output = server.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.ends_with('\n'));
    let replies: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 3);
    assert_eq!(replies[0]["id"], 1);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2024-11-05");
    assert_eq!(replies[1]["id"], 2);
    assert!(
        replies[1]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "list_notebooks")
    );
    assert_eq!(replies[2]["id"], 3);
    let notebooks: Value =
        serde_json::from_str(replies[2]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(notebooks[0]["id"], notebook["id"]);

    // The same server, asked for a notebook outside the grant, refuses it —
    // while the anonymous form has no grant at all to fall back on.
    let anonymous = Command::new(env!("CARGO_BIN_EXE_open-notebook-core"))
        .args(["--mcp", "--data-dir"])
        .arg(data_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut anonymous = anonymous;
    {
        let mut input = anonymous.stdin.take().unwrap();
        write!(input, "{}\r\n", json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_notebooks","arguments":{}}})).unwrap();
    }
    let output = anonymous.wait_with_output().unwrap();
    let reply: Value = serde_json::from_str(String::from_utf8(output.stdout).unwrap().lines().next().unwrap()).unwrap();
    assert!(
        reply["error"]["message"].as_str().unwrap().contains("未注册"),
        "{reply}"
    );
}
