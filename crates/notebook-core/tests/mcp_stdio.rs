use open_notebook_core::store;
use rusqlite::Connection;
use serde_json::{Value, json};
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
    drop(db);

    let mut server = Command::new(env!("CARGO_BIN_EXE_open-notebook-core"))
        .args(["--mcp", "--data-dir"])
        .arg(data_dir.path())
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
}
