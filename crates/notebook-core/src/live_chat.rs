//! Ephemeral chat events. Only the validated, committed turn is a result.
use crate::{ApiError, Result};
use axum::response::sse::{Event, KeepAlive, Sse};
use futures_util::{Stream, stream};
use serde_json::{Value, json};
use std::{convert::Infallible, future::Future};
use tokio::sync::mpsc;

#[cfg(test)]
mod tests;

pub(crate) type Feed = mpsc::Sender<Value>;

pub(crate) fn turn_id(body: &Value, streaming: bool) -> Result<String> {
    if streaming && let Some(value) = body.get("request_id") {
        let raw = value.as_str().unwrap_or_default();
        if uuid::Uuid::parse_str(raw).is_ok_and(|uuid| {
            uuid.get_variant() == uuid::Variant::RFC4122
                && uuid.get_version() == Some(uuid::Version::Random)
                && uuid.to_string() == raw
        }) {
            return Ok(raw.to_owned());
        }
        return Err(ApiError::validation("request_id 必须是标准小写 v4 UUID"));
    }
    Ok(crate::id())
}

pub(crate) fn duplicate() -> ApiError {
    ApiError {
        status: axum::http::StatusCode::CONFLICT,
        code: "conflict",
        message: "此请求 ID 已保存，请查看会话记录，不要重复发送。".into(),
    }
}

pub(crate) fn event(value: Value) -> std::result::Result<Event, Infallible> {
    Ok(Event::default().data(value.to_string()))
}

pub(crate) fn disconnect() -> ApiError {
    ApiError::validation("接收端已断开，未保存不完整的问答")
}

pub(crate) async fn emit(feed: Option<&Feed>, value: Value) -> Result<()> {
    if let Some(feed) = feed {
        feed.send(value).await.map_err(|_| disconnect())?;
    }
    Ok(())
}

pub(crate) async fn phase(feed: Option<&Feed>, phase: &str) -> Result<()> {
    emit(feed, json!({"type":"phase","phase":phase})).await
}

pub(crate) fn ensure_connected(feed: Option<&Feed>) -> Result<()> {
    if feed.is_some_and(Feed::is_closed) {
        Err(disconnect())
    } else {
        Ok(())
    }
}

pub(crate) fn stream_chat<F>(
    run: impl FnOnce(Feed) -> F + Send + 'static,
) -> Sse<impl Stream<Item = std::result::Result<Event, Infallible>>>
where
    F: Future<Output = Result<Value>> + Send + 'static,
{
    let (tx, rx) = mpsc::channel(8);
    tokio::spawn(async move {
        // Dropping the HTTP response drops its receiver. Stop awaiting model I/O
        // immediately. If a complete turn already entered SQLite, read history
        // to disambiguate a lost acknowledgment; never replay automatically.
        let result = tokio::select! {
            biased;
            _ = tx.closed() => return,
            result = run(tx.clone()) => result,
        };
        let terminal = match result {
            Ok(result) => json!({"type":"complete","result":result}),
            Err(error) => json!({"type":"error","code":error.code,"message":error.message}),
        };
        let _ = tx.send(terminal).await;
    });
    Sse::new(stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|value| (event(value), rx))
    }))
    .keep_alive(KeepAlive::default())
}
