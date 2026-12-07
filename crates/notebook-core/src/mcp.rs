//! Read-only stdio MCP server. It never starts the HTTP API or writes the workspace.
use crate::store;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    path::Path,
};

pub(crate) fn run(data_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if !data_dir.is_absolute() {
        return Err("--data-dir must be an absolute path".into());
    }
    let db = Connection::open_with_flags(
        data_dir.join("notebook.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON;")?;
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    while let Some(body) = read_frame(&mut input)? {
        let message: Value = serde_json::from_slice(&body)?;
        if let Some(response) = dispatch(&db, &message) {
            write_frame(&mut output, &response)?;
        }
    }
    Ok(())
}

fn read_frame(input: &mut impl Read) -> Result<Option<Vec<u8>>, Box<dyn std::error::Error>> {
    let mut header = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if input.read(&mut byte)? == 0 {
            return Ok(None);
        }
        header.push(byte[0]);
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
        if header.len() > 8 * 1024 {
            return Err("MCP header is too large".into());
        }
    }
    let text = String::from_utf8_lossy(&header);
    let length = text
        .lines()
        .find_map(|line| line.split_once(':').and_then(|(name, value)| {
            name.eq_ignore_ascii_case("Content-Length").then_some(value.trim())
        }))
        .ok_or("MCP frame is missing Content-Length")?
        .parse::<usize>()?;
    if length > 1024 * 1024 {
        return Err("MCP message is too large".into());
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

fn write_frame(output: &mut impl Write, message: &Value) -> Result<(), Box<dyn std::error::Error>> {
    let body = serde_json::to_vec(message)?;
    write!(output, "Content-Length: {}\r\n\r\n", body.len())?;
    output.write_all(&body)?;
    output.flush()?;
    Ok(())
}

pub(crate) fn dispatch(db: &Connection, message: &Value) -> Option<Value> {
    let method = message["method"].as_str().unwrap_or_default();
    let id = message.get("id").cloned();
    if id.is_none() {
        return None;
    }
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "open-notebook", "version": env!("CARGO_PKG_VERSION")}
        })),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => call_tool(db, &message["params"]),
        _ => Err("不支持的 MCP 方法".to_owned()),
    };
    Some(match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(message) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": message}}),
    })
}

fn tools() -> Vec<Value> {
    vec![
        tool("list_notebooks", "列出本地笔记本", json!({"type": "object", "properties": {}})),
        tool("list_sources", "列出一本笔记本里的资料", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}}, "required": ["notebook_id"]})),
        tool("list_notes", "列出一本笔记本里的笔记", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}}, "required": ["notebook_id"]})),
        tool("search_notes", "在一本笔记本的笔记标题和正文中查找", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}, "query": {"type": "string"}}, "required": ["notebook_id", "query"]})),
        tool("search_sources", "在一本笔记本的资料标题和正文中查找", json!({"type": "object", "properties": {"notebook_id": {"type": "string"}, "query": {"type": "string"}}, "required": ["notebook_id", "query"]})),
        tool("get_source", "读取一份资料的标题和正文开头", json!({"type": "object", "properties": {"source_id": {"type": "string"}}, "required": ["source_id"]})),
    ]
}

fn tool(name: &str, description: &str, schema: Value) -> Value {
    json!({"name": name, "description": description, "inputSchema": schema})
}

fn call_tool(db: &Connection, params: &Value) -> std::result::Result<Value, String> {
    let name = params["name"].as_str().unwrap_or_default();
    let args = &params["arguments"];
    let text = match name {
        "list_notebooks" => serde_json::to_string(&store::list_notebooks(db).map_err(|e| e.message)?)
            .map_err(|e| e.to_string())?,
        "list_sources" => {
            let id = required_arg(args, "notebook_id")?;
            serde_json::to_string(&store::list_sources(db, &id).map_err(|e| e.message)?)
                .map_err(|e| e.to_string())?
        }
        "list_notes" => {
            let id = required_arg(args, "notebook_id")?;
            serde_json::to_string(&store::list_notes(db, &id).map_err(|e| e.message)?)
                .map_err(|e| e.to_string())?
        }
        "search_notes" => {
            let id = required_arg(args, "notebook_id")?;
            let query = required_arg(args, "query")?;
            serde_json::to_string(&search_notes(db, &id, &query)?).map_err(|e| e.to_string())?
        }
        "search_sources" => {
            let id = required_arg(args, "notebook_id")?;
            let query = required_arg(args, "query")?;
            serde_json::to_string(&search_sources(db, &id, &query)?).map_err(|e| e.to_string())?
        }
        "get_source" => {
            let id = required_arg(args, "source_id")?;
            serde_json::to_string(&source_excerpt(db, &id)?).map_err(|e| e.to_string())?
        }
        _ => return Err("未知工具".into()),
    };
    Ok(json!({"content": [{"type": "text", "text": text}], "isError": false}))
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
        .query_map(rusqlite::params![notebook_id, needle], |row| {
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
        .query_map(rusqlite::params![notebook_id, needle], |row| {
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

    #[test]
    fn lists_only_the_requested_notebook() {
        let mut db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let notebook = store::create_notebook(&db, "可见笔记本", "").unwrap();
        let id = notebook["id"].as_str().unwrap();
        store::create_note(&db, id, "抗体笔记", "亲和力需要实验测定", "manual").unwrap();
        let response = dispatch(&db, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_notes","arguments":{"notebook_id":id,"query":"亲和力"}}})).unwrap();
        assert!(response["result"]["content"][0]["text"].as_str().unwrap().contains("抗体笔记"));
        let source = store::insert_source(
            &mut db,
            id,
            "实验记录",
            "text",
            vec![store::Page { page: None, text: "SPR 测定亲和力".into() }],
            None,
        )
        .unwrap();
        let found = dispatch(&db, &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_sources","arguments":{"notebook_id":id,"query":"SPR"}}})).unwrap();
        assert!(found["result"]["content"][0]["text"].as_str().unwrap().contains("实验记录"));
        let detail = dispatch(&db, &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_source","arguments":{"source_id":source["id"]}}})).unwrap();
        assert!(detail["result"]["content"][0]["text"].as_str().unwrap().contains("SPR 测定亲和力"));
        assert!(dispatch(&db, &json!({"jsonrpc":"2.0","method":"notifications/initialized"})).is_none());
    }
}
