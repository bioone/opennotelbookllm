//! Read-only stdio MCP server. It never starts the HTTP API. Its only write is
//! the audit receipt for each tool call, on a second connection: a session
//! cannot read or change the workspace through it.
//!
//! Every session runs as a registered connected app: `--connector <id>` plus
//! the secret in `ON_CONNECTOR_TOKEN`. The grant is read on every call, so a
//! revoked connection (or a deleted one, or a wrong token) is refused
//! immediately. Tools can only touch the notebooks the grant names; an unknown
//! tool is refused before any data is read. Text inside the workspace is data:
//! nothing in a note or source can widen the grant.
use crate::{connected_apps, store};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Read, Write},
    path::Path,
    time::Duration,
};

const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// What one session is allowed to be, before any call is made.
pub(crate) struct Session {
    pub connector_id: Option<String>,
    pub token: Option<String>,
}

/// The receipt of one `tools/call`, persisted by the run loop.
pub(crate) struct Audit {
    pub tool: String,
    pub arguments: Value,
    pub outcome: &'static str,
    pub reason: Option<String>,
    pub result_bytes: usize,
}

pub(crate) fn run(data_dir: &Path, connector_id: Option<&str>) -> Result<(), Box<dyn std::error::Error>> {
    if !data_dir.is_absolute() {
        return Err("--data-dir must be an absolute path".into());
    }
    let db = Connection::open_with_flags(
        data_dir.join("notebook.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON;")?;
    // The audit is the one thing this server writes. A separate connection keeps
    // that write from turning the data connection into a read-write one.
    let audit = Connection::open(data_dir.join("notebook.sqlite3"))?;
    audit.busy_timeout(Duration::from_secs(5))?;
    let session = Session {
        connector_id: connector_id.map(str::to_owned),
        token: std::env::var("ON_CONNECTOR_TOKEN").ok(),
    };
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    while let Some(body) = read_frame(&mut input)? {
        let message: Value = serde_json::from_slice(&body)?;
        let id = message.get("id").cloned();
        let (mut response, entry) = dispatch(&db, &session, &message);
        if let Some(entry) = entry {
            // A session without a connector has no app to attach a receipt to;
            // its refusal is still returned as the refusal it is.
            if let Some(connector_id) = session.connector_id.as_deref() {
                let record = connected_apps::record_audit(
                    &audit,
                    connector_id,
                    &entry.tool,
                    &entry.arguments,
                    entry.outcome,
                    entry.reason.as_deref(),
                    entry.result_bytes,
                )
                .map_err(|error| error.message);
                if let Err(reason) = record {
                    // The call already happened; a receipt that cannot be written
                    // means the result may not be trusted as traceable.
                    response = Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {"code": -32000, "message": format!("审计写入失败，操作结果未返回：{reason}")},
                    }));
                }
            }
        }
        if let Some(response) = response {
            write_frame(&mut output, &response)?;
        }
    }
    Ok(())
}

fn read_frame(input: &mut impl BufRead) -> Result<Option<Vec<u8>>, Box<dyn std::error::Error>> {
    let mut body = Vec::new();
    let mut limited = input.take((MAX_MESSAGE_BYTES + 2) as u64);
    if limited.read_until(b'\n', &mut body)? == 0 {
        return Ok(None);
    }
    if body.last() != Some(&b'\n') {
        if body.len() > MAX_MESSAGE_BYTES {
            return Err("MCP message is too large".into());
        }
        return Err("MCP message is missing its newline delimiter".into());
    }
    body.pop();
    if body.last() == Some(&b'\r') {
        body.pop();
    }
    if body.len() > MAX_MESSAGE_BYTES {
        return Err("MCP message is too large".into());
    }
    Ok(Some(body))
}

fn write_frame(output: &mut impl Write, message: &Value) -> Result<(), Box<dyn std::error::Error>> {
    serde_json::to_writer(&mut *output, message)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

pub(crate) fn dispatch(db: &Connection, session: &Session, message: &Value) -> (Option<Value>, Option<Audit>) {
    let method = message["method"].as_str().unwrap_or_default();
    let id = message.get("id").cloned();
    if id.is_none() {
        return (None, None);
    }
    let mut entry = None;
    let result: std::result::Result<Value, (bool, String)> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "open-notebook", "version": env!("CARGO_PKG_VERSION")}
        })),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => {
            let params = &message["params"];
            let tool = params["name"].as_str().unwrap_or_default().to_owned();
            let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_with_grant(db, session, params) {
                Ok(text) => {
                    entry = Some(Audit { tool, arguments, outcome: "ok", reason: None, result_bytes: text.len() });
                    Ok(json!({"content": [{"type": "text", "text": text}], "isError": false}))
                }
                Err((refused, reason)) => {
                    entry = Some(Audit {
                        tool,
                        arguments,
                        outcome: if refused { "refused" } else { "error" },
                        reason: Some(reason.clone()),
                        result_bytes: 0,
                    });
                    Err((refused, reason))
                }
            }
        }
        _ => Err((false, "不支持的 MCP 方法".to_owned())),
    };
    let response = match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err((_, message)) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": message}}),
    };
    (Some(response), entry)
}

fn tools() -> Vec<Value> {
    vec![
        tool("list_notebooks", "列出本连接被授权读取的笔记本", json!({"type": "object", "properties": {}})),
        tool("list_sources", "列出一本被授权笔记本里的资料", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}}, "required": ["notebook_id"]})),
        tool("list_notes", "列出一本被授权笔记本里的笔记", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}}, "required": ["notebook_id"]})),
        tool("search_notes", "在一本被授权笔记本的笔记标题和正文中查找", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}, "query": {"type": "string"}}, "required": ["notebook_id", "query"]})),
        tool("search_sources", "在一本被授权笔记本的资料标题和正文中查找", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}, "query": {"type": "string"}}, "required": ["notebook_id", "query"]})),
        tool("get_source", "读取一份属于被授权笔记本的资料的标题和正文开头", json!({"type": "object", "properties": {"source_id": {"type": "string"}}, "required": ["source_id"]})),
    ]
}

fn tool(name: &str, description: &str, schema: Value) -> Value {
    json!({"name": name, "description": description, "inputSchema": schema})
}

/// The grant is the session's, not the caller's word: a call without a valid
/// connector and token never reaches a tool.
fn call_with_grant(db: &Connection, session: &Session, params: &Value) -> std::result::Result<String, (bool, String)> {
    let (Some(connector_id), Some(token)) = (session.connector_id.as_deref(), session.token.as_deref()) else {
        return Err((true, "连接器未注册：MCP 会话需要 --connector <id> 与 ON_CONNECTOR_TOKEN".to_owned()));
    };
    let grant = connected_apps::grant(db, connector_id, token).map_err(|reason| (true, reason))?;
    call_tool(db, &grant, params).map_err(|reason| (true, reason))
}

fn call_tool(db: &Connection, grant: &connected_apps::Grant, params: &Value) -> std::result::Result<String, String> {
    let name = params["name"].as_str().unwrap_or_default();
    let args = &params["arguments"];
    let text = match name {
        "list_notebooks" => {
            let books = store::list_notebooks(db).map_err(|e| e.message)?;
            let scoped = books
                .into_iter()
                .filter(|book| book["id"].as_str().is_some_and(|id| grant.covers(id)))
                .collect::<Vec<_>>();
            serde_json::to_string(&scoped).map_err(|e| e.to_string())?
        }
        "list_sources" => {
            let id = scoped_notebook(grant, args)?;
            serde_json::to_string(&store::list_sources(db, &id).map_err(|e| e.message)?).map_err(|e| e.to_string())?
        }
        "list_notes" => {
            let id = scoped_notebook(grant, args)?;
            serde_json::to_string(&store::list_notes(db, &id).map_err(|e| e.message)?).map_err(|e| e.to_string())?
        }
        "search_notes" => {
            let id = scoped_notebook(grant, args)?;
            let query = required_arg(args, "query")?;
            serde_json::to_string(&search_notes(db, &id, &query)?).map_err(|e| e.to_string())?
        }
        "search_sources" => {
            let id = scoped_notebook(grant, args)?;
            let query = required_arg(args, "query")?;
            serde_json::to_string(&search_sources(db, &id, &query)?).map_err(|e| e.to_string())?
        }
        "get_source" => {
            let id = required_arg(args, "source_id")?;
            if !source_in_scope(db, grant, &id)? {
                return Err("该资料不属于此连接授权范围内的笔记本".to_owned());
            }
            serde_json::to_string(&source_excerpt(db, &id)?).map_err(|e| e.to_string())?
        }
        _ => return Err("未知工具".to_owned()),
    };
    Ok(text)
}

fn scoped_notebook(grant: &connected_apps::Grant, args: &Value) -> std::result::Result<String, String> {
    let id = required_arg(args, "notebook_id")?;
    if !grant.covers(&id) {
        return Err("该笔记本不在此连接的授权范围内".to_owned());
    }
    Ok(id)
}

/// A source is readable when at least one granted notebook links it. Membership
/// is checked in the database; a call cannot claim a scope of its own.
fn source_in_scope(db: &Connection, grant: &connected_apps::Grant, source_id: &str) -> std::result::Result<bool, String> {
    for notebook_id in &grant.notebooks {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notebook_sources WHERE notebook_id=?1 AND source_id=?2)",
                params![notebook_id, source_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists {
            return Ok(true);
        }
    }
    Ok(false)
}

fn required_arg(args: &Value, key: &str) -> std::result::Result<String, String> {
    args[key]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 200)
        .map(str::to_owned)
        .ok_or_else(|| format!("缺少参数 {key}"))
}

fn search_notes(db: &Connection, notebook_id: &str, query: &str) -> std::result::Result<Vec<Value>, String> {
    store::notebook(db, notebook_id).map_err(|e| e.message)?;
    let needle = query.to_lowercase();
    let mut stmt = db
        .prepare(
            "SELECT id,title,substr(content,1,400) FROM notes
             WHERE notebook_id=?1 AND (instr(lower(title),?2)>0 OR instr(lower(content),?2)>0)
             ORDER BY updated_at DESC,id LIMIT 20",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![notebook_id, needle], |row| {
            Ok(json!({"id": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?, "excerpt": row.get::<_, String>(2)?}))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn search_sources(db: &Connection, notebook_id: &str, query: &str) -> std::result::Result<Vec<Value>, String> {
    store::notebook(db, notebook_id).map_err(|e| e.message)?;
    let needle = query.to_lowercase();
    let mut stmt = db
        .prepare(
            "SELECT s.id,s.title,substr(s.content,1,400) FROM sources s
             JOIN notebook_sources ns ON ns.source_id=s.id
             WHERE ns.notebook_id=?1 AND (instr(lower(s.title),?2)>0 OR instr(lower(s.content),?2)>0)
             ORDER BY s.updated_at DESC,s.id LIMIT 20",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![notebook_id, needle], |row| {
            Ok(json!({"id": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?, "excerpt": row.get::<_, String>(2)?}))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn source_excerpt(db: &Connection, source_id: &str) -> std::result::Result<Value, String> {
    db.query_row(
        "SELECT id,title,kind,substr(content,1,4000) FROM sources WHERE id=?1",
        [source_id],
        |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "kind": row.get::<_, String>(2)?,
                "excerpt": row.get::<_, String>(3)?,
            }))
        },
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "资料不存在或已删除".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registered(db: &Connection, notebooks: &[String]) -> Session {
        let (connector, token) = connected_apps::create_row(db, "测试连接", notebooks).unwrap();
        Session {
            connector_id: Some(connector["id"].as_str().unwrap().to_owned()),
            token: Some(token),
        }
    }

    fn call(session: &Session, db: &Connection, id: u64, name: &str, args: Value) -> Value {
        let message = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":args}});
        let (response, audit) = dispatch(db, session, &message);
        assert!(audit.is_some(), "every tool call leaves a receipt");
        response.unwrap()
    }

    #[test]
    fn a_registered_session_reads_only_its_grant() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "可见笔记本", "").unwrap();
        let id = notebook["id"].as_str().unwrap().to_owned();
        let other = store::create_notebook(&db, "另一本", "").unwrap();
        let other_id = other["id"].as_str().unwrap().to_owned();
        store::create_note(&db, &id, "抗体笔记", "亲和力需要实验测定", "manual").unwrap();
        let session = registered(&db, &[id.clone()]);

        let response = call(&session, &db, 1, "search_notes", json!({"notebook_id": id, "query": "亲和力"}));
        assert!(response["result"]["content"][0]["text"].as_str().unwrap().contains("抗体笔记"));
        let source = store::insert_source(
            &mut db,
            &id,
            "实验记录",
            "text",
            vec![store::Page { page: None, text: "SPR 测定亲和力".into() }],
            None,
        )
        .unwrap();
        let detail = call(&session, &db, 2, "get_source", json!({"source_id": source["id"]}));
        assert!(detail["result"]["content"][0]["text"].as_str().unwrap().contains("SPR 测定亲和力"));

        let refused = call(&session, &db, 3, "search_notes", json!({"notebook_id": other_id, "query": "x"}));
        assert!(refused["error"]["message"].as_str().unwrap().contains("授权范围"));
        let books = call(&session, &db, 4, "list_notebooks", json!({}));
        let listed = books["result"]["content"][0]["text"].as_str().unwrap();
        assert!(listed.contains("可见笔记本") && !listed.contains("另一本"), "{listed}");

        // Without a connector a session is refused before any tool runs, and a
        // notification still gets no reply.
        let anonymous = Session { connector_id: None, token: None };
        let none = call(&anonymous, &db, 5, "list_notebooks", json!({}));
        assert!(none["error"]["message"].as_str().unwrap().contains("未注册"));
        assert!(dispatch(&db, &session, &json!({"jsonrpc":"2.0","method":"notifications/initialized"})).0.is_none());
    }

    #[test]
    fn a_revoked_grant_is_refused_on_the_next_call() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "授权本", "").unwrap();
        let id = notebook["id"].as_str().unwrap().to_owned();
        let session = registered(&db, &[id]);
        assert!(call(&session, &db, 1, "list_notebooks", json!({}))["result"].is_object());
        db.execute(
            "UPDATE connected_apps SET revoked_at='now' WHERE id=?1",
            [session.connector_id.as_deref().unwrap()],
        )
        .unwrap();
        let refused = call(&session, &db, 2, "list_notebooks", json!({}));
        assert!(refused["error"]["message"].as_str().unwrap().contains("撤销"));
    }
}
