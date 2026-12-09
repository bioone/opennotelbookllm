//! Framing and terminal rules for the three existing chat protocols.
use crate::{ApiError, Result, live_chat};
use futures_util::StreamExt;
use serde_json::{Value, json};

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHARS: usize = 100_000;

#[derive(Clone, Copy)]
pub(super) enum Protocol {
    OpenAi,
    Anthropic,
    Ollama,
    Gemini,
}

impl Protocol {
    pub(super) fn from_response(kind: &str, response: &reqwest::Response) -> Result<Option<Self>> {
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        Ok(match (kind, mime.as_str()) {
            (_, "application/json") => None,
            ("openai", "text/event-stream") => Some(Self::OpenAi),
            ("anthropic", "text/event-stream") => Some(Self::Anthropic),
            ("gemini", "text/event-stream") => Some(Self::Gemini),
            ("ollama", "application/x-ndjson" | "application/ndjson") => Some(Self::Ollama),
            _ => {
                return Err(ApiError::provider(
                    "模型未返回预期的 SSE、NDJSON 或 JSON 响应；请检查接口地址",
                ));
            }
        })
    }

    fn check_reason(self, reason: &Value, optional: bool) -> Result<()> {
        match (self, reason.as_str()) {
            (Self::OpenAi | Self::Ollama, Some("stop"))
            | (Self::Anthropic, Some("end_turn" | "stop_sequence"))
            | (Self::Gemini, Some("STOP")) => Ok(()),
            (_, None) if optional && reason.is_null() => Ok(()),
            (
                _,
                Some("length" | "max_tokens" | "MAX_TOKENS" | "model_context_window_exceeded"),
            ) => Err(ApiError::provider(
                "模型达到输出上限，未保存不完整的回答；请缩短问题或更换模型",
            )),
            (
                _,
                Some(
                    "content_filter"
                        | "refusal"
                        | "SAFETY"
                        | "RECITATION"
                        | "BLOCKLIST"
                        | "PROHIBITED_CONTENT",
                ),
            ) => Err(ApiError::provider("内容过滤中止了生成，未保存回答")),
            _ => Err(ApiError::provider("模型未正常完成文本生成，未保存回答")),
        }
    }
}

pub(super) fn check_buffered(kind: &str, value: &Value) -> Result<()> {
    if !value["error"].is_null() {
        return Err(remote_error());
    }
    match kind {
        "anthropic" => Protocol::Anthropic.check_reason(&value["stop_reason"], true),
        "gemini" => {
            if value["promptFeedback"]["blockReason"].is_string() {
                return Err(ApiError::provider("内容过滤中止了生成，未保存回答"));
            }
            Protocol::Gemini.check_reason(&value["candidates"][0]["finishReason"], true)
        }
        "ollama" if value["done"] != false => {
            Protocol::Ollama.check_reason(&value["done_reason"], true)
        }
        "ollama" => Err(incomplete()),
        _ => Protocol::OpenAi.check_reason(&value["choices"][0]["finish_reason"], true),
    }
}

pub(super) fn body_error(error: reqwest::Error) -> ApiError {
    if error.is_timeout() {
        super::transport_error(error)
    } else {
        ApiError::provider("读取远端响应时连接中断，未保存不完整的回答；请重试")
    }
}

fn invalid() -> ApiError {
    ApiError::provider("模型返回了无法解析的流式事件，未保存回答")
}
fn incomplete() -> ApiError {
    ApiError::provider("模型连接在正常结束前断开，未保存不完整的回答；请重试")
}
fn remote_error() -> ApiError {
    ApiError::provider("模型服务中止了流式响应，未保存回答；请检查服务状态")
}

fn delta_text(value: &Value) -> Result<String> {
    if value.is_null() {
        Ok(String::new())
    } else {
        value.as_str().map(str::to_owned).ok_or_else(invalid)
    }
}

/// A provider delta is untrusted, and reasoning tags may span deltas. Do not
/// forward either dedicated reasoning fields or any part of a tagged block.
#[derive(Default)]
struct Visible {
    pending: String,
    depth: usize,
    output: String,
    chars: usize,
}
impl Visible {
    fn push(&mut self, text: &str) -> Result<&str> {
        self.chars += text.chars().count();
        if self.chars > MAX_CHARS || text.contains('\0') {
            return Err(ApiError::provider(
                "模型输出包含无法保存的文本或超过处理上限",
            ));
        }
        let start = self.output.len();
        self.pending.push_str(text);
        let mut tail = self.pending.as_str();
        const OPEN: &str = "<think>";
        const CLOSE: &str = "</think>";
        while !tail.is_empty() {
            if let Some(rest) = tail.strip_prefix(OPEN) {
                self.depth += 1;
                tail = rest;
            } else if let Some(rest) = tail.strip_prefix(CLOSE) {
                self.depth = self.depth.checked_sub(1).ok_or_else(invalid)?;
                tail = rest;
            } else {
                let marker = tail.find('<').unwrap_or(tail.len());
                let skip = if marker > 0 {
                    marker
                } else if OPEN.starts_with(tail) || CLOSE.starts_with(tail) {
                    break;
                } else {
                    1
                };
                if self.depth == 0 {
                    self.output.push_str(&tail[..skip]);
                }
                tail = &tail[skip..];
            }
        }
        let consumed = self.pending.len() - tail.len();
        self.pending.drain(..consumed);
        Ok(&self.output[start..])
    }

    fn finish(self) -> Result<String> {
        if self.depth != 0 || self.pending.len() > 1 {
            return Err(incomplete());
        }
        let output = self.output + &self.pending;
        if output.trim().is_empty() {
            return Err(ApiError::provider("模型没有返回最终回答；请重试或调整模型"));
        }
        Ok(output)
    }
}

struct Decoder {
    protocol: Protocol,
    finished: bool,
    done: bool,
    usage: Value,
}
impl Decoder {
    fn record(&mut self, raw: &str) -> Result<String> {
        if matches!(self.protocol, Protocol::OpenAi) && raw == "[DONE]" {
            if !self.finished {
                return Err(incomplete());
            }
            self.done = true;
            return Ok(String::new());
        }
        let v: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
        if !v.is_object() {
            return Err(invalid());
        }
        if v.get("error").is_some_and(|error| !error.is_null()) || v["type"] == "error" {
            return Err(remote_error());
        }
        let text = match self.protocol {
            Protocol::OpenAi => {
                if v["usage"].is_object() {
                    self.usage = v["usage"].clone();
                }
                let choices = v["choices"].as_array().ok_or_else(invalid)?;
                let mut choices = choices
                    .iter()
                    .filter(|choice| choice.get("index").is_none() || choice["index"] == 0);
                let Some(first) = choices.next() else {
                    return Ok(String::new());
                };
                if self.finished
                    || !first.is_object()
                    || choices.next().is_some()
                    || (!first["delta"].is_object() && !first["delta"].is_null())
                    || (first["delta"].is_null() && first["finish_reason"].is_null())
                {
                    return Err(invalid());
                }
                if !first["finish_reason"].is_null() {
                    self.protocol.check_reason(&first["finish_reason"], false)?;
                    self.finished = true;
                }
                delta_text(&first["delta"]["content"])?
            }
            Protocol::Anthropic => match v["type"].as_str() {
                Some("message_start") => {
                    if v["message"]["usage"].is_object() {
                        self.usage = v["message"]["usage"].clone();
                    }
                    String::new()
                }
                Some("content_block_start")
                    if v["content_block"]["type"] == "text" && !self.finished =>
                {
                    v["content_block"]["text"]
                        .as_str()
                        .ok_or_else(invalid)?
                        .to_owned()
                }
                Some("content_block_delta")
                    if v["delta"]["type"] == "text_delta" && !self.finished =>
                {
                    v["delta"]["text"].as_str().ok_or_else(invalid)?.to_owned()
                }
                Some("message_delta") => {
                    if self.finished {
                        return Err(invalid());
                    }
                    if !v["delta"]["stop_reason"].is_null() {
                        self.protocol
                            .check_reason(&v["delta"]["stop_reason"], false)?;
                        self.finished = true;
                    }
                    if let Some(usage) = v["usage"].as_object() {
                        if let Some(current) = self.usage.as_object_mut() {
                            current.extend(usage.clone());
                        } else {
                            self.usage = v["usage"].clone();
                        }
                    }
                    String::new()
                }
                Some("message_stop") => {
                    if !self.finished {
                        return Err(incomplete());
                    }
                    self.done = true;
                    String::new()
                }
                Some("content_block_start" | "content_block_delta") if self.finished => {
                    return Err(invalid());
                }
                Some(_) => String::new(), // Includes ping, thinking and signature deltas.
                None => return Err(invalid()),
            },
            Protocol::Ollama => {
                let done = v["done"].as_bool().ok_or_else(invalid)?;
                if done {
                    self.protocol.check_reason(&v["done_reason"], true)?;
                    self.usage = json!({"prompt_tokens":v["prompt_eval_count"],"completion_tokens":v["eval_count"]});
                    self.done = true;
                }
                delta_text(&v["message"]["content"])?
            }
            Protocol::Gemini => {
                if v["promptFeedback"]["blockReason"].is_string() {
                    return Err(ApiError::provider("内容过滤中止了生成，未保存回答"));
                }
                if v["usageMetadata"].is_object() {
                    self.usage = json!({
                        "prompt_tokens": v["usageMetadata"]["promptTokenCount"],
                        "completion_tokens": v["usageMetadata"]["candidatesTokenCount"],
                    });
                }
                let Some(first) = v["candidates"].as_array().and_then(|c| c.first()) else {
                    return Ok(String::new());
                };
                if !first["finishReason"].is_null() {
                    self.protocol.check_reason(&first["finishReason"], false)?;
                    self.finished = true;
                    self.done = true;
                }
                first["content"]["parts"]
                    .as_array()
                    .map(|parts| {
                        parts
                            .iter()
                            .filter(|part| part["thought"] != true)
                            .filter_map(|part| part["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("")
                    })
                    .unwrap_or_default()
            }
        };
        Ok(text)
    }
}

#[derive(Default)]
struct Frames {
    line: Vec<u8>,
    data: String,
    skip_lf: bool,
    has_data: bool,
    started: bool,
}
impl Frames {
    fn line(&mut self, ndjson: bool) -> Result<Option<String>> {
        let line = std::str::from_utf8(&self.line).map_err(|_| invalid())?;
        let line = if self.started {
            line
        } else {
            line.trim_start_matches('\u{feff}')
        };
        self.started = true;
        if ndjson {
            return Ok((!line.trim().is_empty()).then(|| line.to_owned()));
        }
        if line.is_empty() {
            self.has_data = false;
            return Ok((!self.data.is_empty()).then(|| std::mem::take(&mut self.data)));
        }
        if let Some(value) = line
            .strip_prefix("data:")
            .or_else(|| (line == "data").then_some(""))
        {
            if self.has_data {
                self.data.push('\n');
            }
            self.has_data = true;
            self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
        }
        Ok(None)
    }
}

pub(super) async fn read(
    response: reqwest::Response,
    protocol: Protocol,
    feed: Option<&live_chat::Feed>,
    grounded: bool,
) -> Result<(String, Value)> {
    let mut gate = grounded.then(crate::grounded_reply::StreamGate::default);
    let ndjson = matches!(protocol, Protocol::Ollama);
    let mut frames = Frames::default();
    let mut visible = Visible::default();
    let mut decoder = Decoder {
        protocol,
        finished: false,
        done: false,
        usage: Value::Null,
    };
    let mut seen = 0;
    let mut bytes = response.bytes_stream();
    while let Some(chunk) = bytes.next().await {
        let chunk = chunk.map_err(body_error)?;
        seen += chunk.len();
        if seen > MAX_BYTES {
            return Err(ApiError::provider("模型的流式响应超过大小限制"));
        }
        for &byte in &chunk {
            let skip = frames.skip_lf && byte == b'\n';
            frames.skip_lf = byte == b'\r';
            if skip {
                continue;
            }
            if !matches!(byte, b'\n' | b'\r') {
                frames.line.push(byte);
                continue;
            }
            let frame = frames.line(ndjson)?;
            frames.line.clear();
            if let Some(raw) = frame {
                let text = decoder.record(&raw)?;
                let delta = visible.push(&text)?;
                emit_delta(feed, &mut gate, delta, decoder.done).await?;
                if decoder.done {
                    return Ok((visible.finish()?, decoder.usage));
                }
            }
        }
    }
    // A final NDJSON record need not have a trailing newline. SSE, by contrast,
    // dispatches only when the empty line has arrived.
    if ndjson
        && !frames.line.is_empty()
        && let Some(raw) = frames.line(true)?
    {
        let text = decoder.record(&raw)?;
        let delta = visible.push(&text)?;
        emit_delta(feed, &mut gate, delta, decoder.done).await?;
        if decoder.done {
            return Ok((visible.finish()?, decoder.usage));
        }
    }
    Err(incomplete())
}

async fn emit_delta(
    feed: Option<&live_chat::Feed>,
    gate: &mut Option<crate::grounded_reply::StreamGate>,
    delta: &str,
    done: bool,
) -> Result<()> {
    let Some(feed) = feed else { return Ok(()); };
    if let Some(gate) = gate {
        if let Some(text) = gate.push(delta).or_else(|| if done { gate.finish() } else { None }) {
            live_chat::emit(Some(feed), json!({"type":"delta","content":text})).await?;
        }
    } else if !delta.is_empty() {
        live_chat::emit(Some(feed), json!({"type":"delta","content":delta})).await?;
    }
    Ok(())
}
