//! Directed prerequisite edges between the learning objectives of one notebook.
//!
//! A knowledge point is an existing versioned learning objective. An edge
//! `dependent_id -> prerequisite_id` says the dependent objective should be
//! studied after its prerequisite. The whole graph is one opaque JSON document
//! per notebook in the already-installed generic `app_settings` store
//! (`learning.relations.v1:<notebook_id>`), so no migration and no second
//! lesson table are needed. Every mutation refuses a self edge, a cycle, a
//! dangling target or an objective from another notebook, and adding or
//! removing the same edge twice is idempotent. Deleting an objective prunes
//! every edge that touches it; rewriting one keeps them, because edges are
//! keyed by the stable objective id and never by a revision.
use crate::{ApiError, AppState, Result, now, required, store};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{delete, get},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) const RELATIONS_POLICY_VERSION: i64 = 1;
pub(super) const KEY_PREFIX: &str = "learning.relations.v1:";
const MAX_ID: usize = 100;

pub(super) fn key(notebook_id: &str) -> String {
    format!("{KEY_PREFIX}{notebook_id}")
}

/// How many stored edges this notebook's relation document holds. A missing or
/// unparseable document is reported as zero edges and is still removed by its
/// key, because the key itself proves ownership.
pub(crate) fn count_notebook(db: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(read_edges(db, notebook_id).map(|edges| edges.len()).unwrap_or(0))
}

/// Delete this notebook's relation document inside the caller's transaction.
pub(crate) fn purge_notebook(tx: &Connection, notebook_id: &str) -> Result<usize> {
    Ok(tx.execute("DELETE FROM app_settings WHERE key=?1", [key(notebook_id)])?)
}

/// Read-only inventory of relation documents whose notebook is gone.
pub(crate) fn count_orphans(db: &Connection) -> Result<usize> {
    let mut statement = db.prepare("SELECT key FROM app_settings WHERE key GLOB ?1")?;
    let keys = statement
        .query_map([format!("{KEY_PREFIX}*")], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let notebooks = crate::memory::known_notebooks(db)?;
    Ok(keys
        .iter()
        .filter(|key| {
            key.strip_prefix(KEY_PREFIX)
                .map(|notebook_id| !notebooks.contains(notebook_id))
                .unwrap_or(true)
        })
        .count())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Edge {
    pub(super) dependent_id: String,
    pub(super) prerequisite_id: String,
    pub(super) created_at: String,
}

pub(super) struct Graph {
    pub(super) nodes: Vec<Value>,
    pub(super) edges: Vec<Edge>,
}

fn corrupted() -> ApiError {
    ApiError::internal("先修关系记录损坏，原记录保留")
}

fn edge_json(edge: &Edge) -> Value {
    json!({
        "dependent_id": edge.dependent_id,
        "prerequisite_id": edge.prerequisite_id,
        "created_at": edge.created_at,
    })
}

/// The raw stored edges, deduplicated and sorted. A malformed document fails
/// loudly instead of being reinterpreted as an empty graph.
fn read_edges(db: &Connection, notebook_id: &str) -> Result<Vec<Edge>> {
    let Some(encoded) = store::get_setting(db, &key(notebook_id))? else {
        return Ok(Vec::new());
    };
    let document: Value = serde_json::from_str(&encoded).map_err(|_| corrupted())?;
    let rows = document["edges"].as_array().ok_or_else(corrupted)?;
    let valid_id = |value: Option<&Value>| -> Result<String> {
        value
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty() && id.chars().count() <= MAX_ID && !id.contains('\0'))
            .map(str::to_owned)
            .ok_or_else(corrupted)
    };
    let mut seen = HashSet::new();
    let mut edges = Vec::new();
    for row in rows {
        let dependent_id = valid_id(row.get("dependent_id"))?;
        let prerequisite_id = valid_id(row.get("prerequisite_id"))?;
        let created_at = row["created_at"].as_str().unwrap_or_default().to_owned();
        if seen.insert((dependent_id.clone(), prerequisite_id.clone())) {
            edges.push(Edge { dependent_id, prerequisite_id, created_at });
        }
    }
    edges.sort_by(|one, two| (&one.dependent_id, &one.prerequisite_id).cmp(&(&two.dependent_id, &two.prerequisite_id)));
    Ok(edges)
}

fn write_edges(tx: &Connection, notebook_id: &str, edges: &[Edge]) -> Result<()> {
    let mut sorted = edges.to_vec();
    sorted.sort_by(|one, two| (&one.dependent_id, &one.prerequisite_id).cmp(&(&two.dependent_id, &two.prerequisite_id)));
    let rows = sorted.iter().map(edge_json).collect::<Vec<_>>();
    store::set_setting(tx, &key(notebook_id), &serde_json::to_string(&json!({ "edges": rows }))?)
}

fn objective_nodes(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id,title,revision,status FROM learning_objectives WHERE notebook_id=?1 ORDER BY created_at,id",
    )?;
    Ok(stmt
        .query_map([notebook_id], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "revision": row.get::<_, i64>(2)?,
                "status": row.get::<_, String>(3)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?)
}

/// The graph as every reader sees it: nodes are the notebook's objectives and
/// an edge whose endpoint no longer exists is never returned. A deletion made
/// outside this API therefore cannot leave a live edge behind.
pub(super) fn load_graph(db: &Connection, notebook_id: &str) -> Result<Graph> {
    let nodes = objective_nodes(db, notebook_id)?;
    let known: HashSet<&str> = nodes.iter().filter_map(|node| node["id"].as_str()).collect();
    let edges = read_edges(db, notebook_id)?
        .into_iter()
        .filter(|edge| known.contains(edge.dependent_id.as_str()) && known.contains(edge.prerequisite_id.as_str()))
        .collect();
    Ok(Graph { nodes, edges })
}

fn graph_view(nodes: &[Value], edges: &[Edge]) -> Value {
    json!({
        "policy_version": RELATIONS_POLICY_VERSION,
        "nodes": nodes,
        "edges": edges.iter().map(edge_json).collect::<Vec<_>>(),
    })
}

fn ensure_node(db: &Connection, notebook_id: &str, objective_id: &str) -> Result<()> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM learning_objectives WHERE id=?1 AND notebook_id=?2)",
        params![objective_id, notebook_id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        // A missing and a foreign objective fail identically: a foreign title
        // must never be confirmed through a relation request.
        Err(ApiError::missing("学习目标"))
    }
}

/// Whether `from` transitively depends on `target` following prerequisite
/// edges. Adding `target -> from` would then close a cycle.
fn depends_on(edges: &[Edge], from: &str, target: &str) -> bool {
    let mut seen = HashSet::new();
    let mut stack = vec![from.to_owned()];
    while let Some(node) = stack.pop() {
        if !seen.insert(node.clone()) {
            continue;
        }
        for edge in edges.iter().filter(|edge| edge.dependent_id == node) {
            if edge.prerequisite_id == target {
                return true;
            }
            stack.push(edge.prerequisite_id.clone());
        }
    }
    false
}

fn add_edge(tx: &Connection, notebook_id: &str, dependent_id: &str, prerequisite_id: &str) -> Result<Value> {
    ensure_node(tx, notebook_id, dependent_id)?;
    ensure_node(tx, notebook_id, prerequisite_id)?;
    if dependent_id == prerequisite_id {
        return Err(ApiError::validation("先修关系不能指向目标自己"));
    }
    let graph = load_graph(tx, notebook_id)?;
    if depends_on(&graph.edges, prerequisite_id, dependent_id) {
        return Err(ApiError::validation("先修关系不能形成循环"));
    }
    let existing = graph
        .edges
        .iter()
        .find(|edge| edge.dependent_id == dependent_id && edge.prerequisite_id == prerequisite_id)
        .cloned();
    let (edges, created) = match existing {
        Some(_) => (graph.edges, false),
        None => {
            let mut edges = graph.edges;
            edges.push(Edge {
                dependent_id: dependent_id.to_owned(),
                prerequisite_id: prerequisite_id.to_owned(),
                created_at: now(),
            });
            (edges, true)
        }
    };
    if created {
        write_edges(tx, notebook_id, &edges)?;
    }
    let mut view = graph_view(&graph.nodes, &edges);
    let edge = edges
        .iter()
        .find(|edge| edge.dependent_id == dependent_id && edge.prerequisite_id == prerequisite_id)
        .map(edge_json)
        .unwrap_or(Value::Null);
    view["edge"] = edge;
    view["created"] = json!(i64::from(created));
    view["idempotent"] = json!(!created);
    Ok(view)
}

fn remove_edge(tx: &Connection, notebook_id: &str, dependent_id: &str, prerequisite_id: &str) -> Result<Value> {
    let graph = load_graph(tx, notebook_id)?;
    let kept = graph
        .edges
        .iter()
        .filter(|edge| edge.dependent_id != dependent_id || edge.prerequisite_id != prerequisite_id)
        .cloned()
        .collect::<Vec<_>>();
    let removed = graph.edges.len() - kept.len();
    if removed > 0 {
        write_edges(tx, notebook_id, &kept)?;
    }
    let mut view = graph_view(&graph.nodes, &kept);
    view["removed"] = json!(removed as i64);
    view["idempotent"] = json!(removed == 0);
    Ok(view)
}

/// Prune every edge whose endpoint no longer exists in the notebook and return
/// how many were removed. Called in the same transaction that deletes an
/// objective, so a deleted objective can never keep an edge.
pub(super) fn prune_edges(tx: &Connection, notebook_id: &str) -> Result<i64> {
    let stored = read_edges(tx, notebook_id)?;
    let known: HashSet<String> = objective_nodes(tx, notebook_id)?
        .iter()
        .filter_map(|node| node["id"].as_str().map(str::to_owned))
        .collect();
    let kept = stored
        .iter()
        .filter(|edge| known.contains(&edge.dependent_id) && known.contains(&edge.prerequisite_id))
        .cloned()
        .collect::<Vec<_>>();
    let removed = stored.len() - kept.len();
    if removed > 0 {
        write_edges(tx, notebook_id, &kept)?;
    }
    Ok(removed as i64)
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/relations",
            get(list).post(add),
        )
        .route(
            "/api/notebooks/{notebook_id}/learning-objectives/relations/{dependent_id}/{prerequisite_id}",
            delete(remove),
        )
}

async fn list(State(state): State<AppState>, Path(notebook_id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(
        state
            .db_read(move |db| {
                store::notebook(db, &notebook_id)?;
                let graph = load_graph(db, &notebook_id)?;
                Ok(graph_view(&graph.nodes, &graph.edges))
            })
            .await?,
    ))
}

async fn add(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let dependent_id = required(&body, "dependent_id", MAX_ID)?;
    let prerequisite_id = required(&body, "prerequisite_id", MAX_ID)?;
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let value = add_edge(&tx, &notebook_id, &dependent_id, &prerequisite_id)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}

async fn remove(
    State(state): State<AppState>,
    Path((notebook_id, dependent_id, prerequisite_id)): Path<(String, String, String)>,
) -> Result<Json<Value>> {
    let payload = state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &notebook_id)?;
            let value = remove_edge(&tx, &notebook_id, &dependent_id, &prerequisite_id)?;
            tx.commit()?;
            Ok(value)
        })
        .await?;
    Ok(Json(payload))
}
