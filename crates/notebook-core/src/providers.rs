use crate::{ApiError, AppState, Result, egress, retrieval};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_util::StreamExt;
use notebook_gemini_adapter as gemini;
use serde_json::{Value, json};
use std::net::{IpAddr, SocketAddr};
use url::Url;
mod streaming;
pub(crate) mod media;
use crate::live_chat::Feed;

pub fn validate_base_url(value: &str) -> Result<String> {
    let parsed = Url::parse(value).map_err(|_| ApiError::validation("模型服务地址不是有效 URL"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.query().is_some()
    {
        return Err(ApiError::validation(
            "模型地址只接受不含账户、密码、查询参数或片段的 http(s) URL",
        ));
    }
    Ok(value.trim_end_matches('/').to_owned())
}
pub(crate) fn endpoint(provider: &Value, suffix: &str) -> String {
    let base = provider["base_url"]
        .as_str()
        .unwrap_or_default()
        .trim_end_matches('/');
    if suffix.starts_with("api/") && base.ends_with("/api") {
        format!("{base}/{}", suffix.trim_start_matches("api/"))
    } else {
        format!("{base}/{suffix}")
    }
}
pub fn fingerprint(provider: &Value) -> String {
    retrieval::hash(&format!(
        "{}\n{}\n{}",
        provider["kind"].as_str().unwrap_or_default(),
        provider["base_url"]
            .as_str()
            .unwrap_or_default()
            .trim_end_matches('/'),
        provider["embedding_model"].as_str().unwrap_or_default()
    ))
}

pub(crate) struct ProviderCredential {
    kind: String,
    base_url: String,
    secret: String,
}

impl ProviderCredential {
    pub(crate) fn new(kind: &str, base_url: &str, secret: String) -> Self {
        Self {
            kind: kind.to_owned(),
            base_url: base_url.to_owned(),
            secret,
        }
    }

    pub(crate) fn for_endpoint(&self, kind: &str, base_url: &str) -> Option<&str> {
        if self.kind != kind {
            return None;
        }
        let saved = Url::parse(self.base_url.trim_end_matches('/')).ok()?;
        let requested = Url::parse(base_url.trim_end_matches('/')).ok()?;
        (saved == requested).then_some(self.secret.as_str())
    }

    pub(crate) fn for_provider(&self, provider: &Value) -> Option<&str> {
        self.for_endpoint(provider["kind"].as_str()?, provider["base_url"].as_str()?)
    }
}

/// Configuration and credentials travel together for the lifetime of one request/job.
/// No Serialize/Debug implementation: credentials cannot accidentally enter API responses or logs.
#[derive(Clone)]
pub struct ProviderSnapshot {
    info: Value,
    secret: String,
}
impl ProviderSnapshot {
    pub(crate) fn gemini_key_header(&self) -> Result<reqwest::header::HeaderValue> {
        gemini_api_key_header(&self.secret)
    }

    pub(crate) fn with_optional_bearer_auth(
        &self,
        request: reqwest::RequestBuilder,
    ) -> reqwest::RequestBuilder {
        if self.secret.is_empty() {
            request
        } else {
            request.bearer_auth(&self.secret)
        }
    }
}
impl std::ops::Deref for ProviderSnapshot {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.info
    }
}
pub async fn snapshot(state: &AppState, id: Option<String>) -> Result<ProviderSnapshot> {
    let _guard = state.provider_config_lock.read().await;
    let info = state
        .db(move |db| crate::store::provider(db, id.as_deref()))
        .await?;
    let secret = state
        .keys
        .read()
        .await
        .get(info["id"].as_str().unwrap_or_default())
        .and_then(|credential| credential.for_provider(&info))
        .unwrap_or_default()
        .to_owned();
    Ok(ProviderSnapshot { info, secret })
}
async fn json_response(response: reqwest::Response) -> Result<Value> {
    check_status(&response)?;
    let bytes = bounded_bytes(response, 4 * 1024 * 1024).await?;
    serde_json::from_slice(&bytes).map_err(|_| {
        ApiError::provider("模型服务未返回有效 JSON，请检查 API 地址是否指向接口而不是网页")
    })
}
pub(crate) fn check_status(response: &reqwest::Response) -> Result<()> {
    let status = response.status();
    if !status.is_success() {
        let explanation = match status.as_u16() {
            401 | 403 => "认证失败，请检查 API Key、模型权限和服务地址",
            404 => "找不到接口或模型，请检查 base URL 与模型名称",
            429 => "请求受到限速或配额不足，请稍后重试",
            400 | 422 => "服务拒绝了请求，请检查模型名称、上下文长度及接口兼容性",
            500..=599 => "模型服务暂时不可用",
            _ => "请求未成功",
        };
        return Err(ApiError::provider(format!(
            "模型服务 HTTP {}：{explanation}",
            status.as_u16()
        )));
    }
    Ok(())
}
pub(crate) async fn bounded_bytes(response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(ApiError::provider("远端响应超过大小限制"));
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(streaming::body_error)?;
        if body.len() + chunk.len() > limit {
            return Err(ApiError::provider("远端响应超过大小限制"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
pub(crate) fn transport_error(error: reqwest::Error) -> ApiError {
    if error.is_timeout() {
        ApiError {
            status: axum::http::StatusCode::GATEWAY_TIMEOUT,
            code: "provider_timeout",
            message: "模型服务请求超时；请检查服务状态或缩小上下文后重试".into(),
        }
    } else {
        ApiError::provider("无法连接模型服务，请检查地址、代理和本地服务是否已启动")
    }
}
fn text_content(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.as_str().or_else(|| p.get("text").and_then(Value::as_str)))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

pub(crate) fn buffered_answer_text(kind: &str, response: &Value) -> Result<String> {
    streaming::check_buffered(kind, response)?;
    Ok(match kind {
        "anthropic" => text_content(&response["content"]),
        "gemini" => gemini::response_text(response),
        "ollama" => text_content(&response["message"]["content"]),
        _ => text_content(&response["choices"][0]["message"]["content"]),
    })
}

pub async fn chat(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
) -> Result<(String, Value)> {
    request_chat(
        state,
        provider,
        system,
        messages,
        None,
        ChatResponse::Buffered,
    )
    .await
}

pub(crate) async fn source_chat(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
    output_budget: usize,
) -> Result<(String, Value)> {
    request_chat(
        state,
        provider,
        system,
        messages,
        Some(output_budget),
        ChatResponse::Buffered,
    )
    .await
}

pub(crate) async fn chat_stream(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
    output_budget: Option<usize>,
    feed: Option<&Feed>,
) -> Result<(String, Value)> {
    request_chat(
        state,
        provider,
        system,
        messages,
        output_budget,
        ChatResponse::Stream(feed),
    )
    .await
}

pub(crate) async fn complete_text(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
) -> Result<String> {
    Ok(chat(state, provider, system, messages).await?.0)
}

enum ChatResponse<'a> {
    Buffered,
    Stream(Option<&'a Feed>),
}

fn gemini_api_key_header(secret: &str) -> Result<reqwest::header::HeaderValue> {
    gemini::api_key_header(secret).map_err(|error| match error {
        gemini::Error::MissingApiKey => ApiError::validation("Google Gemini 需要配置有效的 API Key"),
        _ => ApiError::validation("API Key 包含无效的 HTTP 头字符"),
    })
}

async fn request_chat(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
    output_budget: Option<usize>,
    response_mode: ChatResponse<'_>,
) -> Result<(String, Value)> {
    // Decide before any request is built or sent. Under a local-only policy a
    // remote destination must produce this error and zero requests, so this
    // stays the first statement of every provider call.
    let egress_url = provider["base_url"].as_str().unwrap_or_default().to_owned();
    state
        .db_read(move |db| crate::egress::check_egress(db, crate::egress::Channel::Chat, &egress_url))
        .await?;
    let secret = provider.secret.clone();
    let model = provider["chat_model"].as_str().unwrap_or_default();
    let kind = provider["kind"].as_str().unwrap_or_default();
    let output_limit = output_budget.unwrap_or(8192);
    let stream = matches!(response_mode, ChatResponse::Stream(_));
    let request = match kind {
        "anthropic" => state
            .client
            .post(endpoint(provider, "messages"))
            .header("x-api-key", secret)
            .header("anthropic-version", "2023-06-01")
            .json(&json!({"model":model,"max_tokens":output_limit,"system":system,"messages":messages,"stream":stream})),
        "gemini" => {
            let model_path = gemini::model_path(model);
            let suffix = if stream {
                format!("{model_path}:streamGenerateContent?alt=sse")
            } else {
                format!("{model_path}:generateContent")
            };
            let messages = messages.iter().map(|message| {
                let role = if message["role"].as_str() == Some("assistant") {
                    gemini::Role::Assistant
                } else {
                    gemini::Role::User
                };
                (role, text_content(&message["content"]))
            });
            state
                .client
                .post(endpoint(provider, &suffix))
                .header("x-goog-api-key", gemini_api_key_header(&secret)?)
                .json(&gemini::chat_body(Some(system), messages, Some(output_limit)))
        }
        "ollama" => {
            let mut conversation = vec![json!({"role":"system","content":system})];
            conversation.extend_from_slice(messages);
            state.client.post(endpoint(provider,"api/chat")).json(&json!({"model":model,"messages":conversation,"stream":stream,"options":{"num_predict":output_limit}}))
        }
        "openai" => {
            let mut conversation = vec![json!({"role":"system","content":system})];
            conversation.extend_from_slice(messages);
            let mut body = json!({"model":model,"messages":conversation,"stream":stream});
            // The effective output limit is sent on every adapter call: the
            // ledger records exactly what the provider was allowed to emit.
            let official = Url::parse(provider["base_url"].as_str().unwrap_or_default())
                .is_ok_and(|url| url.host_str() == Some("api.openai.com"));
            body[if official { "max_completion_tokens" } else { "max_tokens" }] = json!(output_limit);
            let request = state
                .client
                .post(endpoint(provider, "chat/completions"))
                .json(&body);
            provider.with_optional_bearer_auth(request)
        }
        _ => return Err(ApiError::validation("不支持此模型提供商类型")),
    };
    let request = request.build().map_err(transport_error)?;
    let mut meter = crate::usage_ledger::reserve_chat(state, provider, system, messages, output_limit).await?;
    let response = state.client.execute(request).await.map_err(transport_error)?;
    let result = read_chat(response, kind, system, response_mode, meter.as_mut()).await;
    if let Some(meter) = meter {
        meter.finish(state, result.is_ok(), result.as_ref().ok().map(|(text, _)| text.len())).await?;
    }
    result
}

async fn read_chat(
    response: reqwest::Response,
    kind: &str,
    system: &str,
    response_mode: ChatResponse<'_>,
    meter: Option<&mut crate::usage_ledger::Meter>,
) -> Result<(String, Value)> {
    if let ChatResponse::Stream(feed) = response_mode {
        check_status(&response)?;
        if let Some(protocol) = streaming::Protocol::from_response(kind, &response)? {
            return streaming::read(response, protocol, feed, system.ends_with(crate::grounded_reply::PROMPT_SUFFIX)).await;
        }
        // Allow a single explicit JSON response without replaying the request.
    }
    let response = json_response(response).await?;
    if let Some(meter) = meter {
        meter.observe(kind, &response);
    }
    let content = buffered_answer_text(kind, &response)?;
    if content.chars().count() > 100_000 {
        return Err(ApiError::provider(
            "模型输出超过安全处理上限，请要求更短的答案",
        ));
    }
    let clean = open_notebook_text_utils::clean_thinking_content(content)
        .map_err(|_| ApiError::provider("模型返回了无法处理的文本"))?;
    if clean.trim().is_empty() {
        return Err(ApiError::provider(
            "模型没有返回最终回答（可能仅返回了推理过程）；请重试或调整模型",
        ));
    }
    let usage = if kind == "gemini" && response["usageMetadata"].is_object() {
        json!({
            "prompt_tokens": response["usageMetadata"]["promptTokenCount"],
            "completion_tokens": response["usageMetadata"]["candidatesTokenCount"],
        })
    } else {
        response.get("usage").cloned().unwrap_or(Value::Null)
    };
    Ok((clean, usage))
}
pub async fn embed(
    state: &AppState,
    provider: &ProviderSnapshot,
    texts: &[String],
) -> Result<Vec<Vec<f64>>> {
    // Decide before any request is built or sent; see `request_chat`.
    let egress_url = provider["base_url"].as_str().unwrap_or_default().to_owned();
    state
        .db_read(move |db| {
            crate::egress::check_egress(db, crate::egress::Channel::Embedding, &egress_url)
        })
        .await?;
    let model = provider["embedding_model"].as_str().unwrap_or_default();
    if model.trim().is_empty() {
        return Err(ApiError::validation(
            "该模型服务尚未配置 embedding 模型，请先在设置中填写",
        ));
    }
    let secret = provider.secret.clone();
    let kind = provider["kind"].as_str().unwrap_or_default();
    let request = match kind {
        "openai" => {
            let mut request = state
                .client
                .post(endpoint(provider, "embeddings"))
                .json(&json!({"model":model,"input":texts}));
            if !secret.is_empty() {
                request = request.bearer_auth(secret);
            }
            request
        }
        "gemini" => {
            let model_path = gemini::model_path(model);
            let requests = texts
                .iter()
                .map(|text| {
                    json!({
                        "model": model_path,
                        "content": { "parts": [{ "text": text }] },
                    })
                })
                .collect::<Vec<_>>();
            state
                .client
                .post(endpoint(provider, &format!("{model_path}:batchEmbedContents")))
                .header("x-goog-api-key", gemini_api_key_header(&secret)?)
                .json(&json!({ "requests": requests }))
        }
        "ollama" => state
            .client
            .post(endpoint(provider, "api/embed"))
            .json(&json!({"model":model,"input":texts})),
        _ => {
            return Err(ApiError::validation(
                "此提供商没有配置受支持的 embedding 接口；请选择 OpenAI 兼容、Gemini 或 Ollama",
            ));
        }
    };
    let response = json_response(request.send().await.map_err(transport_error)?).await?;
    let vectors = if kind == "ollama" {
        response["embeddings"]
            .as_array()
            .cloned()
            .ok_or_else(|| ApiError::provider("embedding 响应缺少 embeddings 数组"))?
    } else if kind == "gemini" {
        response["embeddings"]
            .as_array()
            .ok_or_else(|| ApiError::provider("Gemini embedding 响应缺少 embeddings 数组"))?
            .iter()
            .map(|entry| entry["values"].clone())
            .collect::<Vec<_>>()
    } else {
        let data = response["data"]
            .as_array()
            .ok_or_else(|| ApiError::provider("embedding 响应缺少 data 数组"))?;
        let mut ordered = vec![None; texts.len()];
        for item in data {
            let index = item["index"]
                .as_u64()
                .ok_or_else(|| ApiError::provider("embedding 响应缺少有效 index"))?
                as usize;
            if index >= ordered.len() || ordered[index].is_some() {
                return Err(ApiError::provider("embedding 响应包含重复或无效 index"));
            }
            ordered[index] = Some(item["embedding"].clone());
        }
        ordered
            .into_iter()
            .map(|v| v.ok_or_else(|| ApiError::provider("embedding 响应数量不完整")))
            .collect::<Result<Vec<_>>>()?
    };
    if vectors.len() != texts.len() {
        return Err(ApiError::provider("embedding 响应数量与输入不一致"));
    }
    let result = vectors
        .into_iter()
        .map(|v| {
            let values = v
                .as_array()
                .ok_or_else(|| ApiError::provider("embedding 不是向量数组"))?;
            if values.is_empty() || values.len() > 65_536 {
                return Err(ApiError::provider("embedding 向量维度无效"));
            }
            let vector = values
                .iter()
                .map(|n| {
                    n.as_f64()
                        .filter(|n| n.is_finite())
                        .ok_or_else(|| ApiError::provider("embedding 向量包含无效数值"))
                })
                .collect::<Result<Vec<_>>>()?;
            if vector.iter().all(|v| *v == 0.0) {
                return Err(ApiError::provider("embedding 返回了全零向量"));
            }
            Ok(vector)
        })
        .collect::<Result<Vec<_>>>()?;
    if result.windows(2).any(|w| w[0].len() != w[1].len()) {
        return Err(ApiError::provider("embedding 向量维度不一致"));
    }
    Ok(result)
}

const SPEECH_MODEL: &str = "tts-1";

pub(crate) fn check_speech_provider(provider: &ProviderSnapshot) -> Result<()> {
    if provider["kind"].as_str() != Some("openai") {
        return Err(ApiError::validation(
            "语音合成目前使用 OpenAI 兼容的 /audio/speech 接口，请把默认连接设为这类服务",
        ));
    }
    Ok(())
}

pub async fn synthesize_speech(
    state: &AppState,
    provider: &ProviderSnapshot,
    text: &str,
    voice: &str,
) -> Result<Vec<u8>> {
    // Decide before any request is built or sent; see `request_chat`.
    let egress_url = provider["base_url"].as_str().unwrap_or_default().to_owned();
    state
        .db_read(move |db| crate::egress::check_egress(db, crate::egress::Channel::Speech, &egress_url))
        .await?;
    check_speech_provider(provider)?;
    let allowed = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];
    let voice = if allowed.contains(&voice) { voice } else { "alloy" };
    let secret = provider.secret.clone();
    let mut request = state.client.post(endpoint(provider, "audio/speech")).json(&json!({
        "model": SPEECH_MODEL,
        "input": text,
        "voice": voice,
        "response_format": "mp3",
    }));
    if !secret.is_empty() {
        request = request.bearer_auth(secret);
    }
    media::dispatch(
        state, provider, media::Media::Speech { characters: text.chars().count() }, request,
        8 * 1024 * 1024, |bytes, _| {
            if bytes.len() < 32 {
                return Err(ApiError::provider("语音服务没有返回可播放的音频"));
            }
            Ok(bytes)
        },
    ).await
}

pub async fn transcribe_audio(
    state: &AppState,
    provider: &ProviderSnapshot,
    wav_16k: &[u8],
) -> Result<String> {
    // Decide before any request is built or sent. Under a local-only policy a
    // remote destination must produce this error and zero requests.
    let base_url = provider["base_url"].as_str().unwrap_or_default().to_owned();
    state
        .db_read(move |db| {
            crate::egress::check_egress(db, crate::egress::Channel::Transcription, &base_url)
        })
        .await?;
    let kind = provider["kind"].as_str().unwrap_or_default();
    let secret = provider.secret.clone();
    let transcript = match kind {
        "gemini" => {
            let model = provider["chat_model"].as_str().unwrap_or_default();
            if model.trim().is_empty() {
                return Err(ApiError::validation("请先为 Gemini 连接配置支持音频的模型（如 gemini-2.5-flash）"));
            }
            let model_path = gemini::model_path(model);
            let body = json!({
                "contents": [{
                    "role": "user",
                    "parts": [
                        { "inlineData": { "mimeType": "audio/wav", "data": BASE64.encode(wav_16k) } },
                        { "text": "请逐字准确转录这段音频的全部语音内容，保留原有语言与标点符号，不要总结，只输出转录正文。" }
                    ]
                }],
                "generationConfig": { "maxOutputTokens": 8192 }
            });
            let response = state
                .client
                .post(endpoint(provider, &format!("{model_path}:generateContent")))
                .header("x-goog-api-key", gemini_api_key_header(&secret)?)
                .json(&body)
                .send()
                .await
                .map_err(transport_error)?;
            let val = json_response(response).await?;
            streaming::check_buffered("gemini", &val)?;
            gemini::response_text(&val)
        }
        "openai" => {
            let boundary = format!("----OpenNotebookAudio{}", crate::id().replace('-', ""));
            let mut body = Vec::with_capacity(wav_16k.len() + 512);
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-1\r\n\
                     --{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n\
                     --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
                )
                .as_bytes(),
            );
            body.extend_from_slice(wav_16k);
            body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
            let mut req = state
                .client
                .post(endpoint(provider, "audio/transcriptions"))
                .header(
                    reqwest::header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(body);
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
            let response = req.send().await.map_err(transport_error)?;
            let val = json_response(response).await?;
            val["text"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .to_owned()
        }
        _ => {
            return Err(ApiError::validation(
                "音频语音转录需要默认模型连接为 OpenAI 兼容（Whisper /audio/transcriptions）或 Google Gemini",
            ));
        }
    };
    if transcript.trim().is_empty() {
        return Err(ApiError::validation("音频未识别出可提取的语音文字"));
    }
    Ok(transcript)
}

pub async fn discover_models(state: &AppState, provider: &Value, secret: &str) -> Result<Value> {
    // A probe is a directed departure, not a content one: the only things that
    // leave are the address the user just typed on the settings screen and the
    // credential they pasted next to it. The class is declared here so the
    // exemption is a decision on the record, taken before a request exists.
    egress::decide_at(
        state,
        egress::Egress::Directed(egress::Directed::Probe),
        provider["base_url"].as_str().unwrap_or_default(),
    )
    .await?;
    let kind = provider["kind"].as_str().unwrap_or_default();
    let mut chat_models = Vec::<String>::new();
    let mut embedding_models = Vec::<String>::new();
    match kind {
        "openai" => {
            let mut req = state.client.get(endpoint(provider, "models"));
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
            let res = json_response(req.send().await.map_err(transport_error)?).await?;
            if let Some(items) = res["data"].as_array() {
                for item in items {
                    if let Some(id) = item["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        let lower = id.to_ascii_lowercase();
                        if lower.contains("embed") || lower.contains("bge") {
                            embedding_models.push(id.to_owned());
                        } else {
                            chat_models.push(id.to_owned());
                        }
                    }
                }
            }
        }
        "ollama" => {
            let req = state.client.get(endpoint(provider, "api/tags"));
            let res = json_response(req.send().await.map_err(transport_error)?).await?;
            if let Some(items) = res["models"].as_array() {
                for item in items {
                    if let Some(name) = item["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        let lower = name.to_ascii_lowercase();
                        if lower.contains("embed") || lower.contains("bge") || lower.contains("nomic") {
                            embedding_models.push(name.to_owned());
                        }
                        chat_models.push(name.to_owned());
                    }
                }
            }
        }
        "gemini" => {
            let req = state
                .client
                .get(endpoint(provider, "models"))
                .header("x-goog-api-key", gemini_api_key_header(secret)?);
            let res = json_response(req.send().await.map_err(transport_error)?).await?;
            if let Some(items) = res["models"].as_array() {
                for item in items {
                    let Some(raw_name) = item["name"].as_str() else { continue };
                    let name = raw_name.trim_start_matches("models/").to_owned();
                    let methods = item["supportedGenerationMethods"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    let supports = |m: &str| methods.iter().any(|v| v.as_str() == Some(m));
                    if supports("generateContent") {
                        chat_models.push(name.clone());
                    }
                    if supports("embedContent") || supports("batchEmbedContents") {
                        embedding_models.push(name);
                    }
                }
            }
        }
        "anthropic" => {
            let suffix = if provider["base_url"]
                .as_str()
                .unwrap_or_default()
                .trim_end_matches('/')
                .ends_with("/v1")
            {
                "models"
            } else {
                "v1/models"
            };
            let req = state
                .client
                .get(endpoint(provider, suffix))
                .header("x-api-key", secret)
                .header("anthropic-version", "2023-06-01");
            if let Ok(resp) = req.send().await
                && resp.status().is_success()
                && let Ok(res) = json_response(resp).await
                && let Some(items) = res["data"].as_array()
            {
                for item in items {
                    if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                        chat_models.push(id.to_owned());
                    }
                }
            }
            if chat_models.is_empty() {
                for preset in [
                    "claude-sonnet-4-20250514",
                    "claude-3-7-sonnet-latest",
                    "claude-3-5-haiku-latest",
                ] {
                    chat_models.push(preset.to_owned());
                }
            }
        }
        _ => return Err(ApiError::validation("不支持此模型提供商类型")),
    }
    chat_models.sort();
    chat_models.dedup();
    embedding_models.sort();
    embedding_models.dedup();
    Ok(json!({
        "chat_models": chat_models,
        "embedding_models": embedding_models,
    }))
}

pub async fn test_connection(state: &AppState, provider: &Value, secret: &str) -> Result<Value> {
    // Same class as discovery: the settings screen is what asks, and it is
    // asking about the connection it is being configured with.
    egress::decide_at(
        state,
        egress::Egress::Directed(egress::Directed::Probe),
        provider["base_url"].as_str().unwrap_or_default(),
    )
    .await?;
    let started = std::time::Instant::now();
    let kind = provider["kind"].as_str().unwrap_or_default();
    if kind == "anthropic" {
        let model = provider["chat_model"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("claude-3-5-haiku-latest");
        let resp = state
            .client
            .post(endpoint(provider, "messages"))
            .header("x-api-key", secret)
            .header("anthropic-version", "2023-06-01")
            .json(&json!({
                "model": model,
                "max_tokens": 8,
                "messages": [{ "role": "user", "content": "ping" }]
            }))
            .send()
            .await
            .map_err(transport_error)?;
        let _ = json_response(resp).await?;
        let latency = started.elapsed().as_millis() as u64;
        return Ok(json!({
            "ok": true,
            "latency_ms": latency,
            "message": format!("连接成功（{latency} ms）"),
        }));
    }
    let discovered = discover_models(state, provider, secret).await?;
    let total = discovered["chat_models"].as_array().map_or(0, Vec::len)
        + discovered["embedding_models"].as_array().map_or(0, Vec::len);
    let latency = started.elapsed().as_millis() as u64;
    Ok(json!({
        "ok": true,
        "latency_ms": latency,
        "model_count": total,
        "message": format!("连接成功（{latency} ms，发现 {total} 个可用模型）"),
    }))
}
fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_multicast()
                || ip.octets()[0] == 0
                || ip.octets()[0] >= 240
                || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1])))
        }
        IpAddr::V6(ip) => {
            !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip.is_multicast()
                && !ip.is_unique_local()
                && !ip.is_unicast_link_local()
                && ip
                    .to_ipv4_mapped()
                    .is_none_or(|v| public_address(IpAddr::V4(v)))
        }
    }
}
/// Fetch public web sources only; providers separately permit localhost for Ollama.
/// DNS resolution is pinned for each hop, so redirects and DNS rebinding cannot reach local services.
///
/// The class is a required argument so that no caller can start a fetch without
/// saying what kind of thing it is: a page the user named, or one the
/// application chose for itself, which is refused.
pub async fn fetch_web(
    state: &AppState,
    cause: egress::Directed,
    address: &str,
) -> Result<(String, String)> {
    let fetched = fetch_web_source(state, cause, address).await?;
    Ok((fetched.text, fetched.url))
}

pub(crate) struct WebContent {
    pub text: String,
    pub url: String,
    pub title: Option<String>,
    /// What this address actually yielded. A page is neither, so it stays `None`.
    pub media_kind: Option<MediaKind>,
    /// Per-sentence timings. Only a caption track has them, which is exactly why
    /// a description must never offer time jumping.
    pub cues: Vec<notebook_subtitles::Cue>,
    /// Why the text is what it is when that is not obvious: a caption track that
    /// failed or parsed empty, or a page-text fallback for a video. A clear
    /// explanation is the difference between a fallback and a false transcript.
    pub media_note: Option<String>,
}

/// A public video can yield a timed caption track or only its description. The
/// two must stay distinguishable all the way to the reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaKind {
    Caption,
    Description,
}

impl MediaKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Caption => "caption",
            Self::Description => "description",
        }
    }
}

/// The caption track this video offers, chosen the same way for every caller.
pub(crate) fn choose_caption_track(player: &Value) -> Option<String> {
    let tracks = player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"].as_array()?;
    if tracks.is_empty() {
        return None;
    }
    let chosen = tracks
        .iter()
        .find(|t| t["languageCode"].as_str().is_some_and(|l| l.starts_with("zh")))
        .or_else(|| {
            tracks
                .iter()
                .find(|t| t["languageCode"].as_str().is_some_and(|l| l.starts_with("en")))
        })
        .or_else(|| tracks.first())?;
    let base_url = chosen["baseUrl"].as_str()?;
    Some(if base_url.contains("fmt=") {
        base_url.to_owned()
    } else if base_url.contains('?') {
        format!("{base_url}&fmt=vtt")
    } else {
        format!("{base_url}?fmt=vtt")
    })
}

/// What one video actually yielded, and why when that is not obvious.
pub(crate) struct VideoContent {
    pub text: String,
    pub title: Option<String>,
    pub kind: MediaKind,
    pub cues: Vec<notebook_subtitles::Cue>,
    /// Set only when a caption expectation failed: a chosen track that could not
    /// be downloaded or carried no usable captions, or a transcript without
    /// timings. A plain description (no track at all) needs no extra note.
    pub note: Option<String>,
}

/// Pure: decides what a video yields from its player response and, when a track
/// was found and fetched, the caption bytes. Keeping this free of I/O is what
/// lets a recorded response be replayed in a test.
pub(crate) fn youtube_content(
    player: &Value,
    caption_bytes: Option<&[u8]>,
    caption_fetch_failed: bool,
) -> Option<VideoContent> {
    let title = player["videoDetails"]["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(bytes) = caption_bytes {
        if let Ok(parsed) = notebook_subtitles::parse(bytes) {
            let text = parsed
                .cues
                .iter()
                .map(|cue| {
                    let s = cue.start_ms / 1000;
                    format!("[{:02}:{:02}] {}", s / 60, s % 60, cue.text)
                })
                .collect::<Vec<_>>()
                .join("\n");
            if !text.trim().is_empty() {
                return Some(VideoContent { text, title, kind: MediaKind::Caption, cues: parsed.cues, note: None });
            }
        }
        // Some tracks are served as XML rather than WebVTT.
        let fragment = scraper::Html::parse_fragment(&String::from_utf8_lossy(bytes));
        let selector = scraper::Selector::parse("text").expect("static");
        let lines = fragment
            .select(&selector)
            .map(|node| node.text().collect::<String>().trim().to_owned())
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if !lines.trim().is_empty() {
            // No timings survive this path, so it is a transcript without jumps.
            return Some(VideoContent {
                text: lines,
                title,
                kind: MediaKind::Caption,
                cues: Vec::new(),
                note: Some("字幕没有时间点；可以查看全文，但不能逐句跳转。".to_owned()),
            });
        }
    }
    let description = player["videoDetails"]["shortDescription"]
        .as_str()
        .unwrap_or_default()
        .trim();
    if description.is_empty() {
        return None;
    }
    let note = if caption_bytes.is_some() {
        Some("字幕轨无法解析；正文为视频简介，不是完整转写。".to_owned())
    } else if caption_fetch_failed {
        Some("字幕轨下载失败（地址可能已失效）；正文为视频简介，不是完整转写。".to_owned())
    } else {
        None
    };
    Some(VideoContent {
        text: description.to_owned(),
        title,
        kind: MediaKind::Description,
        cues: Vec::new(),
        note,
    })
}

/// Why a video page fell back to its own text. Each case is a different fact: a
/// chosen track that could not be downloaded, one that downloaded but carried no
/// usable captions, or a video that simply offers neither captions nor a
/// description. None of them is a transcript.
fn youtube_text_fallback_note(track_chosen: bool, caption_bytes: bool) -> &'static str {
    if track_chosen && !caption_bytes {
        "字幕轨下载失败（地址可能已失效），且视频没有简介；正文来自页面文本，不是转写。"
    } else if caption_bytes {
        "字幕轨无法解析，且视频没有简介；正文来自页面文本，不是转写。"
    } else {
        "未找到字幕或简介；正文来自页面文本，不是视频转写。"
    }
}

pub(crate) fn validate_web_url(url: &Url) -> Result<()> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(ApiError::validation(
            "网页资料只接受不含账户或密码的 http(s) 地址",
        ));
    }
    if url.host_str().is_none() {
        return Err(ApiError::validation("网页地址缺少域名"));
    }
    Ok(())
}

fn decode_web_bytes(bytes: &[u8], content_type: &str) -> String {
    if let Some((enc, bom_len)) = encoding_rs::Encoding::for_bom(bytes) {
        return enc.decode_without_bom_handling(&bytes[bom_len..]).0.into_owned();
    }
    let header_charset = content_type
        .split(';')
        .skip(1)
        .find_map(|part| {
            let (k, v) = part.trim().split_once('=')?;
            k.eq_ignore_ascii_case("charset")
                .then(|| v.trim().trim_matches('"').trim_matches('\''))
        })
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()));
    if let Some(enc) = header_charset {
        return enc.decode(bytes).0.into_owned();
    }
    let head_ascii = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    if let Some(idx) = head_ascii.find("charset=") {
        let rest = &head_ascii[idx + 8..];
        let label = rest
            .trim_start_matches(['"', '\'', ' '])
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .next()
            .unwrap_or_default();
        if let Some(enc) = encoding_rs::Encoding::for_label(label.as_bytes()) {
            return enc.decode(bytes).0.into_owned();
        }
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_owned();
    }
    encoding_rs::GB18030.decode(bytes).0.into_owned()
}

fn is_youtube_url(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        let h = host.to_ascii_lowercase();
        h == "youtu.be"
            || h == "youtube.com"
            || h == "www.youtube.com"
            || h == "m.youtube.com"
    })
}

fn extract_youtube_player_json(html: &str) -> Option<Value> {
    let marker = "ytInitialPlayerResponse";
    let pos = html.find(marker)?;
    let rest = &html[pos + marker.len()..];
    let brace_start = rest.find('{')?;
    let slice = &rest[brace_start..];
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escape = false;
    for (idx, ch) in slice.char_indices() {
        if in_string {
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return serde_json::from_str(&slice[..=idx]).ok();
                }
            }
            _ => {}
        }
    }
    None
}

/// Test-only transport seam, debug builds only.
///
/// `ON_WEB_FIXTURE_MAP` names a JSON object of `requested address -> loopback
/// address`. This exists because the production fetcher refuses every
/// non-public address, which is exactly the guard an offline test would have to
/// bypass; the seam moves the fetch to a server the test itself started instead
/// of weakening that guard. An unmapped address is untouched, a mapped target
/// that is not loopback or `localhost` is ignored, and a release build has no
/// code for any of it.
#[cfg(debug_assertions)]
fn web_fixture_target(url: &Url) -> Option<Url> {
    let path = std::env::var("ON_WEB_FIXTURE_MAP").ok()?;
    let raw = std::fs::read_to_string(path).ok()?;
    let entries: std::collections::HashMap<String, String> = serde_json::from_str(&raw).ok()?;
    let target = Url::parse(entries.get(url.as_str())?).ok()?;
    let loopback = match target.host()? {
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
        url::Host::Domain(name) => name.eq_ignore_ascii_case("localhost"),
    };
    (loopback && matches!(target.scheme(), "http" | "https")).then_some(target)
}

/// Opens a user-named public address and returns the response, the landing
/// address and its declared content type.
///
/// Redirects are followed by hand in this loop with the resolved addresses
/// pinned onto the client, so a redirect cannot walk the request onto a private
/// host.
///
/// A test-only transport seam sits in front of the resolution: in debug builds,
/// `ON_WEB_FIXTURE_MAP` may name a JSON object of `requested address -> loopback
/// address`. A mapped address is fetched from the loopback target instead of the
/// public resolution path; an unmapped address keeps the production path, and a
/// mapped target that is not loopback is ignored. Release builds contain no such
/// code. See `web_fixture_target`.
async fn open_public_response(address: &str) -> Result<(reqwest::Response, Url, String)> {
    let mut url = Url::parse(address).map_err(|_| ApiError::validation("网页地址无效"))?;
    for _ in 0..6 {
        validate_web_url(&url)?;
        #[cfg(debug_assertions)]
        let fixture = web_fixture_target(&url);
        #[cfg(not(debug_assertions))]
        let fixture: Option<Url> = None;
        let (client, request_url) = if let Some(target) = fixture {
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .map_err(|_| ApiError::internal("网页客户端初始化失败"))?;
            (client, target)
        } else {
            let host = url
                .host_str()
                .ok_or_else(|| ApiError::validation("网页地址缺少域名"))?;
            let addresses = tokio::net::lookup_host((host, url.port_or_known_default().unwrap_or(443)))
                .await
                .map_err(|_| ApiError::provider("无法解析网页域名"))?
                .collect::<Vec<SocketAddr>>();
            if addresses.is_empty() || addresses.iter().any(|a| !public_address(a.ip())) {
                return Err(ApiError::validation(
                    "网页资料不能访问本机或内网地址；请将正文粘贴为文本资料",
                ));
            }
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .resolve_to_addrs(host, &addresses)
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .map_err(|_| ApiError::internal("网页客户端初始化失败"))?;
            (client, url.clone())
        };
        let response = client
            .get(request_url)
            .header("User-Agent", "OpenNotebookRust/0.1")
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            .send()
            .await
            .map_err(|_| ApiError::provider("网页访问失败，请检查地址或直接粘贴正文"))?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| ApiError::provider("网页重定向缺少目标地址"))?;
            url = url
                .join(location)
                .map_err(|_| ApiError::provider("网页重定向地址无效"))?;
            continue;
        }
        if !response.status().is_success() {
            return Err(ApiError::provider(format!(
                "网页返回 HTTP {}，请将可访问的正文粘贴为文本资料",
                response.status().as_u16()
            )));
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        return Ok((response, url, content_type));
    }
    Err(ApiError::provider("网页重定向次数过多"))
}

/// Bytes of page text this build will hold in memory for one address. A PDF is
/// never decoded as a page, so this bounds text only.
const PAGE_LIMIT_BYTES: usize = 10 * 1024 * 1024;

/// The one declaration of "this address yields text", so the batch import and
/// the direct source route cannot drift apart on what a page is.
fn is_text_response(content_type: &str) -> bool {
    content_type.starts_with("text/")
        || content_type.contains("html")
        || content_type.contains("xml")
        || content_type.contains("vtt")
}

/// `application/pdf`, plus the servers that serve a `.pdf` as a generic byte
/// stream. Kept separate from the text test so a PDF is never decoded as a page.
fn is_pdf_response(content_type: &str, url: &Url) -> bool {
    content_type.contains("pdf")
        || url.path().to_ascii_lowercase().ends_with(".pdf")
}

/// What one import item's address yields.
///
/// This is its own function because the fetch itself cannot be exercised from a
/// test: the fetcher refuses every non-public address, which is exactly the
/// guard a loopback fixture would have to bypass. The decision is what a test
/// can hold still, and the transfer below is then a straight line.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ImportKind {
    Text,
    Pdf,
    Unsupported,
}

pub(crate) fn classify_import_body(content_type: &str, url: &Url) -> ImportKind {
    // A PDF wins over the text test: a `.pdf` address that answers `text/html`
    // is a login or error page, and importing that as a source would be worse
    // than failing in the extractor.
    if is_pdf_response(content_type, url) {
        ImportKind::Pdf
    } else if is_text_response(content_type) {
        ImportKind::Text
    } else {
        ImportKind::Unsupported
    }
}

/// A refusal for a caller that can only use page text — the direct source route
/// and the refresh path. The wording names what arrived, because "not a page"
/// is not useful to someone who pasted a PDF link.
fn not_a_web_page(content_type: &str) -> ApiError {
    ApiError {
        status: axum::http::StatusCode::BAD_REQUEST,
        code: "unsupported_content_type",
        message: format!(
            "此地址返回的是{}，不是文本网页；PDF 或音视频文件请下载后通过「添加资料 -> 上传文件」导入",
            declared_type(content_type)
        ),
    }
}

/// A refusal for the batch import, where a PDF is handled above and anything
/// left really is neither a page nor a PDF.
fn not_a_page_or_pdf(content_type: &str) -> ApiError {
    ApiError {
        status: axum::http::StatusCode::BAD_REQUEST,
        code: "unsupported_content_type",
        message: format!(
            "此地址返回的是{}，不是网页或 PDF；请下载后通过「添加资料 -> 上传文件」导入",
            declared_type(content_type)
        ),
    }
}

fn declared_type(content_type: &str) -> String {
    let declared = content_type.split(';').next().unwrap_or_default().trim();
    if declared.is_empty() {
        "未知类型".into()
    } else {
        declared.to_owned()
    }
}

fn content_too_large(limit: usize) -> ApiError {
    ApiError {
        status: axum::http::StatusCode::PAYLOAD_TOO_LARGE,
        code: "content_too_large",
        message: format!(
            "远端文件超过 {} MB 的导入上限；请下载后裁剪，或改用更小的原件",
            limit / (1024 * 1024)
        ),
    }
}

async fn fetch_public_bytes(address: &str, max_bytes: usize) -> Result<(Vec<u8>, String, Url)> {
    let (response, url, content_type) = open_public_response(address).await?;
    let bytes = bounded_bytes(response, max_bytes).await?;
    Ok((bytes, content_type, url))
}

/// Streams one response body into `target` without holding it in memory, so a
/// fetched PDF can be as large as a picked one. A failed or oversized transfer
/// removes the partial file.
async fn write_public_file(
    response: reqwest::Response,
    target: &std::path::Path,
    limit: usize,
) -> Result<u64> {
    use tokio::io::AsyncWriteExt;
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(content_too_large(limit));
    }
    let mut file = tokio::fs::File::create(target)
        .await
        .map_err(|_| ApiError::validation("导入暂存目录不可用；请检查工作区权限"))?;
    let mut stream = response.bytes_stream();
    let mut written = 0usize;
    let outcome = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(streaming::body_error)?;
            written += chunk.len();
            if written > limit {
                return Err(content_too_large(limit));
            }
            file.write_all(&chunk)
                .await
                .map_err(|_| ApiError::validation("导入暂存写入失败；请检查磁盘空间"))?;
        }
        file.flush()
            .await
            .map_err(|_| ApiError::validation("导入暂存写入失败；请检查磁盘空间"))?;
        Ok(())
    }
    .await;
    if outcome.is_err() {
        drop(file);
        let _ = tokio::fs::remove_file(target).await;
        outcome?;
    }
    Ok(written as u64)
}

fn extract_readable_html(html: &scraper::Html) -> String {
    let candidates = scraper::Selector::parse(
        "article, main, [role='main'], .article-content, .post-content, .entry-content, .markdown-body",
    )
    .expect("static selector");
    let body = scraper::Selector::parse("body").expect("static selector");
    let selected = html
        .select(&candidates)
        .max_by_key(|el| el.text().map(|t| t.trim().len()).sum::<usize>())
        .or_else(|| html.select(&body).next());
    let Some(root) = selected else {
        return String::new();
    };
    let mut lines = Vec::<String>::new();
    for node in root.descendants() {
        let Some(text_node) = node.value().as_text() else { continue };
        let ignored = node.ancestors().any(|a| {
            matches!(
                a.value(),
                scraper::node::Node::Element(e)
                    if matches!(e.name(), "script" | "style" | "noscript" | "nav" | "footer" | "aside" | "svg")
            )
        });
        if ignored {
            continue;
        }
        let piece = text_node.text.split_whitespace().collect::<Vec<_>>().join(" ");
        if piece.is_empty() {
            continue;
        }
        let prefix = node
            .ancestors()
            .find_map(|a| {
                let scraper::node::Node::Element(e) = a.value() else { return None };
                match e.name() {
                    "h1" => Some("# "),
                    "h2" => Some("## "),
                    "h3" => Some("### "),
                    "h4" => Some("#### "),
                    "li" => Some("- "),
                    "blockquote" => Some("> "),
                    _ => None,
                }
            })
            .unwrap_or("");
        let formatted = format!("{prefix}{piece}");
        if lines.last() != Some(&formatted) {
            lines.push(formatted);
        }
    }
    lines.join("\n")
}

pub(crate) async fn fetch_web_source(
    state: &AppState,
    cause: egress::Directed,
    address: &str,
) -> Result<WebContent> {
    // The class decides whether this departure is allowed at all, before the
    // address is parsed, resolved or turned into a request.
    egress::decide_at(state, egress::Egress::Directed(cause), address).await?;
    let (bytes, content_type, url) = fetch_public_bytes(address, PAGE_LIMIT_BYTES).await?;
    if !is_text_response(&content_type) {
        return Err(not_a_web_page(&content_type));
    }
    web_content_from(url, bytes, &content_type).await
}

/// What a user-named address yielded for one batch-import item.
pub(crate) enum ImportBody {
    Text(WebContent),
    /// The address served a PDF. Its pages come from the desktop extractor and
    /// its identity is the bytes themselves, so the bytes are written into the
    /// staging directory under `name` and the existing file handoff takes over.
    StagedPdf { name: String, url: String },
}

/// Fetches one import item's address once, and either returns its text or
/// stages its bytes.
///
/// A PDF is not text: `source_imports` needs a staged original so the file
/// handoff can extract pages and so the identity can be `pdf-bytes-v1:<sha256>`
/// of exactly those bytes. Writing here rather than buffering keeps a large
/// paper out of memory.
pub(crate) async fn fetch_import_body(
    state: &AppState,
    cause: egress::Directed,
    address: &str,
    staging: &std::path::Path,
    max_bytes: usize,
) -> Result<ImportBody> {
    egress::decide_at(state, egress::Egress::Directed(cause), address).await?;
    let (response, url, content_type) = open_public_response(address).await?;
    match classify_import_body(&content_type, &url) {
        ImportKind::Pdf => {
            let name = format!("{}.pdf", crate::id());
            write_public_file(response, &staging.join(&name), max_bytes).await?;
            Ok(ImportBody::StagedPdf {
                name,
                url: url.to_string(),
            })
        }
        ImportKind::Text => {
            let bytes = bounded_bytes(response, PAGE_LIMIT_BYTES).await?;
            Ok(ImportBody::Text(web_content_from(url, bytes, &content_type).await?))
        }
        ImportKind::Unsupported => Err(not_a_page_or_pdf(&content_type)),
    }
}

/// Turns one already-fetched page (or public video) into the text a source
/// needs. Shared by both fetch entry points so a caption track, a title and an
/// empty-body refusal cannot behave differently depending on the caller.
async fn web_content_from(url: Url, bytes: Vec<u8>, content_type: &str) -> Result<WebContent> {
    let raw = decode_web_bytes(&bytes, content_type);
    let mut video_note = None;
    if is_youtube_url(&url) && let Some(player) = extract_youtube_player_json(&raw) {
        // Fetch the caption track only when the response offers one, then let the
        // pure extraction decide what this video actually yields.
        let caption_track = choose_caption_track(&player);
        let caption_bytes = match &caption_track {
            Some(track_url) => fetch_public_bytes(track_url, 4 * 1024 * 1024)
                .await
                .ok()
                .map(|(bytes, _, _)| bytes),
            None => None,
        };
        let caption_fetch_failed = caption_track.is_some() && caption_bytes.is_none();
        if let Some(content) =
            youtube_content(&player, caption_bytes.as_deref(), caption_fetch_failed)
        {
            return Ok(WebContent {
                text: content.text,
                url: url.to_string(),
                title: content.title,
                media_kind: Some(content.kind),
                cues: content.cues,
                media_note: content.note,
            });
        }
        // The player exists but yielded neither usable captions nor a description:
        // this is page text, and the note says so instead of reading as a transcript.
        video_note = Some(
            youtube_text_fallback_note(caption_track.is_some(), caption_bytes.is_some()).to_owned(),
        );
    }
    let mut title = None;
    let text = if content_type.contains("html") {
        let html = scraper::Html::parse_document(&raw);
        let titles = scraper::Selector::parse("title").expect("static selector");
        title = html
            .select(&titles)
            .next()
            .map(|node| {
                node.text()
                    .collect::<String>()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|candidate| !candidate.is_empty());
        extract_readable_html(&html)
    } else {
        raw
    };
    if text.trim().is_empty() {
        return Err(ApiError::validation(
            "网页没有可提取正文，可能需要 JavaScript 或登录；请复制正文导入",
        ));
    }
    Ok(WebContent {
        text,
        url: url.to_string(),
        title,
        media_kind: None,
        cues: Vec::new(),
        media_note: video_note,
    })
}

// ---------------------------------------------------------------------------
// Real web search
//
// T11-B. A research run's candidates have to come from somewhere real. This is
// the only search adapter the build ships: one HTTP request per query against a
// public action-API endpoint that needs no key and no account, which is what
// makes the feature usable out of the box. Nothing is recorded or synthesized
// here — what the endpoint answers is what the user reviews.
// ---------------------------------------------------------------------------

/// The endpoint a run searches when the user configured nothing else. It is a
/// real, public, keyless service whose answers are JSON.
pub const DEFAULT_SEARCH_ENDPOINT: &str = "https://zh.wikipedia.org";

/// How the run should describe where its candidates came from.
pub const SEARCH_PROVIDER_KIND: &str = "mediawiki";

/// MediaWiki caps a plain-text extract, and a candidate body is not a document:
/// the readable text of one hit is a lead section, not a full page.
const SEARCH_EXCERPT_CHARS: usize = 240;
const SEARCH_BODY_LIMIT: usize = 4 * 1024 * 1024;
const SEARCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// One hit of a real search: the address the endpoint reported, its title, a
/// short excerpt, and the text the endpoint returned for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub url: String,
    pub title: String,
    pub excerpt: String,
    /// Empty when the endpoint had no readable text for the page. A candidate
    /// without text can never be imported, which is what the state says.
    pub text: String,
}

/// The action-API address for a configured endpoint. A user may paste the wiki
/// root, the `/w` path or the API address itself; all three mean one endpoint.
pub fn search_api_url(endpoint: &str) -> Result<String> {
    let base = validate_base_url(endpoint)?;
    if base.ends_with("/api.php") {
        return Ok(base);
    }
    if base.ends_with("/w") {
        return Ok(format!("{base}/api.php"));
    }
    Ok(format!("{base}/w/api.php"))
}

/// The full request address for one real query, built with the URL library so a
/// question with spaces, punctuation or non-Latin script is encoded once and
/// correctly. Pure, so the encoding can be checked without a network.
pub fn search_request_url(endpoint: &str, query: &str, limit: usize) -> Result<url::Url> {
    let address = search_api_url(endpoint)?;
    let mut url = url::Url::parse(&address)
        .map_err(|_| ApiError::validation("检索源地址必须是不含账户、密码、查询参数或片段的 http(s) 地址"))?;
    {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in [
            ("action", "query".to_owned()),
            ("format", "json".to_owned()),
            ("formatversion", "2".to_owned()),
            ("generator", "search".to_owned()),
            ("gsrsearch", query.to_owned()),
            ("gsrlimit", limit.clamp(1, 500).to_string()),
            // Lead sections only: a full plain-text extraction is not what an
            // anonymous caller gets back, and a candidate is a lead anyway.
            ("prop", "extracts|info".to_owned()),
            ("exintro", "1".to_owned()),
            ("explaintext", "1".to_owned()),
            ("exlimit", "max".to_owned()),
            ("inprop", "url".to_owned()),
            ("redirects", "1".to_owned()),
            ("utf8", "1".to_owned()),
        ] {
            pairs.append_pair(key, &value);
        }
    }
    Ok(url)
}

fn search_excerpt(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= SEARCH_EXCERPT_CHARS {
        return trimmed.to_owned();
    }
    let mut excerpt = trimmed.chars().take(SEARCH_EXCERPT_CHARS).collect::<String>();
    excerpt.push('…');
    excerpt
}

/// Pure: turns one action-API response into the hits it describes, in the
/// endpoint's own relevance order. Free of I/O, so a recorded response can be
/// replayed in a test, and a response that carried no results (the API answers
/// `{"batchcomplete":true}` and nothing else) yields no hits rather than an
/// error: "found nothing" and "broke" must not look alike.
pub fn parse_mediawiki_search(response: &Value, limit: usize) -> Vec<SearchHit> {
    let Some(pages) = response["query"]["pages"].as_array() else {
        return Vec::new();
    };
    let mut ranked = pages
        .iter()
        .enumerate()
        .filter_map(|(position, page)| {
            // A page the endpoint could not give an address for could never
            // become a source, so it is not offered as a candidate at all.
            let url = page["fullurl"]
                .as_str()
                .or_else(|| page["canonicalurl"].as_str())?
                .trim();
            let title = page["title"].as_str().unwrap_or_default().trim();
            if url.is_empty() || title.is_empty() {
                return None;
            }
            let text = page["extract"].as_str().unwrap_or_default().trim();
            Some((
                page["index"].as_u64().unwrap_or(position as u64 + 1) as usize,
                SearchHit {
                    url: url.to_owned(),
                    title: title.to_owned(),
                    excerpt: search_excerpt(text),
                    text: text.to_owned(),
                },
            ))
        })
        .collect::<Vec<_>>();
    ranked.sort_by_key(|(index, _)| *index);
    ranked.into_iter().take(limit).map(|(_, hit)| hit).collect()
}

fn search_transport_error(error: reqwest::Error) -> ApiError {
    if error.is_timeout() {
        ApiError {
            status: axum::http::StatusCode::GATEWAY_TIMEOUT,
            code: "provider_timeout",
            message: "检索源响应超时；请检查网络，或换一个检索源后重试".into(),
        }
    } else if error.is_connect() {
        ApiError::provider("无法连接检索源，请检查检索源地址、代理与网络")
    } else {
        ApiError::provider("检索请求失败，请检查检索源地址与网络")
    }
}

fn search_status_error(status: axum::http::StatusCode) -> ApiError {
    let explanation = match status.as_u16() {
        301 | 302 | 307 | 308 => "检索源要求跳转到另一个地址；请直接填写跳转后的地址",
        401 | 403 => "检索源拒绝了这次查询（可能需要账户或不允许程序访问）",
        404 => "检索接口不存在；请确认地址指向检索接口（例如 MediaWiki 的 /w/api.php）",
        429 => "检索源限制了请求频率（HTTP 429），请稍后重试或更换检索源",
        500..=599 => "检索源暂时不可用，请稍后重试",
        _ => "检索源没有完成这次查询",
    };
    ApiError::provider(format!("检索源 HTTP {}：{explanation}", status.as_u16()))
}

/// Searches a real endpoint and returns what it answered.
///
/// The question itself leaves this machine, so the egress policy decides before
/// any request is built, exactly as it does for the model channels. The refusal
/// is the same typed `egress_blocked` error, so a caller and the interface can
/// treat a blocked search like any other blocked call. It travels on
/// [`crate::egress::Channel::Search`], so the refusal names what actually leaves
/// - the words typed into a search box - instead of claiming that conversation
/// content is on its way to a model service.
pub async fn search_web(
    state: &AppState,
    endpoint: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<SearchHit>> {
    let egress_url = endpoint.to_owned();
    state
        .db_read(move |db| crate::egress::check_egress(db, crate::egress::Channel::Search, &egress_url))
        .await?;
    let address = search_request_url(endpoint, query, limit)?;
    let meter = crate::usage_ledger::reserve_search(state).await?;
    let result = send_search(state, address, limit).await;
    if let Some(meter) = meter {
        meter.finish(state, result.is_ok(), None).await?;
    }
    result
}

async fn send_search(state: &AppState, address: Url, limit: usize) -> Result<Vec<SearchHit>> {
    let response = state
        .client
        .get(address)
        .header("User-Agent", "OpenNotebookRust/0.1 (research search)")
        .header("Accept", "application/json")
        .timeout(SEARCH_TIMEOUT)
        .send()
        .await
        .map_err(search_transport_error)?;
    if !response.status().is_success() {
        return Err(search_status_error(response.status()));
    }
    let bytes = bounded_bytes(response, SEARCH_BODY_LIMIT).await?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        ApiError::provider("检索源没有返回有效的 JSON，请确认地址指向检索接口而不是网页")
    })?;
    // The action API reports some failures inside a 200 response. Reporting those
    // as "no results" would be a fabricated answer.
    if let Some(info) = value["error"]["info"].as_str() {
        return Err(ApiError::provider(format!("检索源拒绝了这次查询：{info}")));
    }
    Ok(parse_mediawiki_search(&value, limit))
}

#[cfg(test)]
mod search_tests {
    use super::*;

    fn response(pages: Value) -> Value {
        json!({"batchcomplete": true, "query": {"pages": pages}})
    }

    #[test]
    fn a_search_response_becomes_hits_in_the_endpoints_own_order() {
        let value = response(json!([
            {"pageid": 2, "index": 2, "title": "湿润条件", "fullurl": "https://wiki.test/wet", "extract": "湿润条件下的响应时间更慢。"},
            {"pageid": 1, "index": 1, "title": "干燥条件", "fullurl": "https://wiki.test/dry", "extract": "干燥条件下的响应时间中位数为 80 ms。"},
        ]));
        let hits = parse_mediawiki_search(&value, 10);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].title, "干燥条件");
        assert_eq!(hits[0].url, "https://wiki.test/dry");
        assert_eq!(hits[0].text, "干燥条件下的响应时间中位数为 80 ms。");
        assert_eq!(hits[0].excerpt, "干燥条件下的响应时间中位数为 80 ms。");
        assert_eq!(hits[1].title, "湿润条件");
    }

    #[test]
    fn a_page_without_readable_text_is_still_a_hit_without_text() {
        let value = response(json!([
            {"pageid": 1, "index": 1, "title": "工作电压", "fullurl": "https://wiki.test/v", "extract": ""},
        ]));
        let hits = parse_mediawiki_search(&value, 10);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].excerpt, "");
        assert!(hits[0].text.is_empty());
    }

    #[test]
    fn a_long_lead_becomes_a_bounded_excerpt() {
        let long = "响应".repeat(500);
        let value = response(json!([
            {"pageid": 1, "index": 1, "title": "长条目", "fullurl": "https://wiki.test/long", "extract": long},
        ]));
        let hits = parse_mediawiki_search(&value, 10);
        assert_eq!(hits[0].excerpt.chars().count(), SEARCH_EXCERPT_CHARS + 1);
        assert_eq!(hits[0].text.chars().count(), 1000);
    }

    #[test]
    fn pages_the_endpoint_could_not_address_are_not_candidates() {
        let value = response(json!([
            {"pageid": 1, "index": 1, "title": "没有地址", "extract": "正文。"},
            {"pageid": 2, "index": 2, "title": "   ", "fullurl": "https://wiki.test/blank", "extract": "正文。"},
            {"pageid": 3, "index": 3, "title": "可用", "canonicalurl": "https://wiki.test/ok", "extract": "正文。"},
        ]));
        let hits = parse_mediawiki_search(&value, 10);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "可用");
        assert_eq!(hits[0].url, "https://wiki.test/ok");
    }

    #[test]
    fn an_empty_answer_yields_no_hits_and_so_does_an_unrecognized_one() {
        // "found nothing" is what the API answers when nothing matched.
        assert!(parse_mediawiki_search(&json!({"batchcomplete": true}), 10).is_empty());
        // A page-list that is not a list is not an error either, but it can never
        // produce a candidate.
        assert!(parse_mediawiki_search(&json!({"query": {"pages": "nonsense"}}), 10).is_empty());
        assert!(parse_mediawiki_search(&Value::Null, 10).is_empty());
    }

    #[test]
    fn the_limit_is_what_bounds_the_number_of_hits() {
        let pages = (1..=5)
            .map(|index| {
                json!({"pageid": index, "index": index, "title": format!("第 {index} 条"),
                       "fullurl": format!("https://wiki.test/{index}"), "extract": "正文。"})
            })
            .collect::<Vec<_>>();
        assert_eq!(parse_mediawiki_search(&response(json!(pages)), 3).len(), 3);
    }

    #[test]
    fn the_request_address_carries_the_question_and_the_result_limit() {
        let url = search_request_url("https://zh.wikipedia.org", "传感器 响应时间", 7).unwrap();
        assert_eq!(url.path(), "/w/api.php");
        assert_eq!(url.host_str(), Some("zh.wikipedia.org"));
        let pairs = url.query_pairs().collect::<std::collections::HashMap<_, _>>();
        assert_eq!(pairs.get("action").map(|value| value.as_ref()), Some("query"));
        assert_eq!(pairs.get("format").map(|value| value.as_ref()), Some("json"));
        assert_eq!(pairs.get("generator").map(|value| value.as_ref()), Some("search"));
        // The question is carried verbatim once decoded, and encoded on the wire.
        assert_eq!(pairs.get("gsrsearch").map(|value| value.as_ref()), Some("传感器 响应时间"));
        assert!(url.as_str().contains("gsrsearch=%E4%BC%A0%E6%84%9F%E5%99%A8+%E5%93%8D%E5%BA%94%E6%97%B6%E9%97%B4"));
        assert_eq!(pairs.get("gsrlimit").map(|value| value.as_ref()), Some("7"));
        assert_eq!(pairs.get("explaintext").map(|value| value.as_ref()), Some("1"));
        // The limit is a real bound, not a suggestion to the endpoint.
        assert_eq!(
            search_request_url("https://zh.wikipedia.org", "x", 5_000)
                .unwrap()
                .query_pairs()
                .find(|(key, _)| key == "gsrlimit")
                .map(|(_, value)| value.into_owned()),
            Some("500".to_owned())
        );
    }

    #[test]
    fn the_api_address_is_derived_from_any_form_of_the_endpoint() {
        assert_eq!(
            search_api_url("https://zh.wikipedia.org").unwrap(),
            "https://zh.wikipedia.org/w/api.php"
        );
        assert_eq!(
            search_api_url("https://zh.wikipedia.org/").unwrap(),
            "https://zh.wikipedia.org/w/api.php"
        );
        assert_eq!(
            search_api_url("https://zh.wikipedia.org/w").unwrap(),
            "https://zh.wikipedia.org/w/api.php"
        );
        assert_eq!(
            search_api_url("https://zh.wikipedia.org/w/api.php").unwrap(),
            "https://zh.wikipedia.org/w/api.php"
        );
        // A local endpoint stays local: a self-hosted search service is allowed.
        assert_eq!(
            search_api_url("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080/w/api.php"
        );
        for rejected in [
            "https://wiki.test/w/api.php?q=x",
            "https://user:pass@wiki.test",
            "ftp://wiki.test",
            "not a url",
        ] {
            assert!(search_api_url(rejected).is_err(), "{rejected} must be refused");
        }
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;
    use axum::{Json, Router, http::HeaderMap, routing::post};
    #[tokio::test]
    async fn in_flight_job_keeps_its_endpoint_and_key_when_provider_is_edited() {
        let seen = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let capture = seen.clone();
        let service = Router::new().route(
            "/v1/embeddings",
            post(move |headers: HeaderMap| {
                let capture = capture.clone();
                async move {
                    capture.lock().await.push(
                        headers
                            .get("authorization")
                            .unwrap()
                            .to_str()
                            .unwrap()
                            .to_owned(),
                    );
                    Json(json!({"data":[{"index":0,"embedding":[1.0,0.2]}]}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::open(&temp.path().join("test.db"), "s".repeat(48)).unwrap();
        let pid = crate::id();
        let first_id = pid.clone();
        let first_url = old_url.clone();
        state.db(move|db|{db.execute("INSERT INTO providers(id,name,kind,base_url,chat_model,embedding_model,is_default) VALUES(?1,'test','openai',?2,'chat','embed',1)",rusqlite::params![first_id,first_url])?;Ok(())}).await.unwrap();
        state
            .keys
            .write()
            .await
            .insert(pid.clone(), ProviderCredential::new("openai", &old_url, "old-key-for-test".into()));
        let old = snapshot(&state, Some(pid.clone())).await.unwrap();
        {
            let _guard = state.provider_config_lock.write().await;
            let changed_id = pid.clone();
            state
                .db(move |db| {
                    db.execute(
                        "UPDATE providers SET base_url='http://127.0.0.1:1/v1' WHERE id=?1",
                        [changed_id],
                    )?;
                    Ok(())
                })
                .await
                .unwrap();
            state
                .keys
                .write()
                .await
                .insert(pid.clone(), ProviderCredential::new("openai", "http://127.0.0.1:1/v1", "new-key-for-test".into()));
        }
        let response = embed(&state, &old, &["document".into()]).await.unwrap();
        assert_eq!(response, vec![vec![1.0, 0.2]]);
        assert_eq!(*seen.lock().await, vec!["Bearer old-key-for-test"]);
        let new = snapshot(&state, Some(pid)).await.unwrap();
        assert_eq!(new["base_url"], "http://127.0.0.1:1/v1");
        assert_eq!(new.secret, "new-key-for-test");
        server.abort();
    }
}

#[cfg(test)]
mod media_tests {
    use super::*;

    fn player(captions: Option<&str>, description: &str) -> Value {
        let mut captions_block = json!({"playerCaptionsTracklistRenderer": {"captionTracks": []}});
        if let Some(track) = captions {
            captions_block["playerCaptionsTracklistRenderer"]["captionTracks"] =
                json!([{"languageCode": "zh", "baseUrl": track}]);
        }
        json!({
            "videoDetails": {"title": "公开视频", "shortDescription": description},
            "captions": captions_block,
        })
    }

    const VTT: &[u8] = b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nfirst sentence\n\n00:00:04.000 --> 00:00:06.000\nsecond sentence\n";

    #[test]
    fn a_caption_track_yields_timed_cues() {
        let content = youtube_content(&player(Some("https://example.org/c"), "ignored"), Some(VTT), false).unwrap();
        assert_eq!(content.kind, MediaKind::Caption);
        assert_eq!(content.title.as_deref(), Some("公开视频"));
        assert_eq!(content.cues.len(), 2);
        assert_eq!(content.cues[0].start_ms, 1000);
        assert_eq!(content.cues[1].text, "second sentence");
        // The text keeps the timings so a reader can show them.
        assert!(content.text.contains("[00:01] first sentence"));
        assert!(content.text.contains("[00:04] second sentence"));
        assert_eq!(content.note, None, "a parsed caption track needs no fallback note");
    }

    #[test]
    fn a_video_with_only_a_description_yields_no_cues() {
        let content = youtube_content(&player(None, "只有简介，没有字幕。"), None, false).unwrap();
        assert_eq!(content.kind, MediaKind::Description);
        assert_eq!(content.title.as_deref(), Some("公开视频"));
        assert_eq!(content.text, "只有简介，没有字幕。");
        // No timings, so nothing may offer per-sentence time jumping.
        assert!(content.cues.is_empty());
        assert_eq!(content.note, None, "a video that simply has no track needs no extra note");
    }

    #[test]
    fn an_empty_caption_track_falls_back_to_the_description() {
        // A track that exists but carries no usable cues must not be reported as
        // a caption, because that would promise jumps that do not exist.
        let content = youtube_content(&player(Some("https://example.org/c"), "简介正文。"), Some(b"WEBVTT\n\n"), false).unwrap();
        assert_eq!(content.kind, MediaKind::Description);
        assert!(content.cues.is_empty());
        assert!(content.note.as_deref().unwrap_or_default().contains("无法解析"));
    }

    #[test]
    fn a_failed_caption_download_says_so_when_the_description_stands_in() {
        let content = youtube_content(&player(Some("https://example.org/c"), "简介正文。"), None, true).unwrap();
        assert_eq!(content.kind, MediaKind::Description);
        assert!(content.note.as_deref().unwrap_or_default().contains("字幕轨下载失败"));
    }

    #[test]
    fn an_xml_transcript_without_timings_says_it_cannot_jump() {
        let xml = "<transcript><text start=\"1\">甲</text><text start=\"2\">乙</text></transcript>".as_bytes();
        let content = youtube_content(&player(Some("https://example.org/c"), "简介"), Some(xml), false).unwrap();
        assert_eq!(content.kind, MediaKind::Caption);
        assert!(content.cues.is_empty());
        assert!(content.note.as_deref().unwrap_or_default().contains("不能逐句跳转"));
    }

    #[test]
    fn the_page_text_fallback_names_why_no_track_was_used() {
        assert!(youtube_text_fallback_note(true, false).contains("下载失败"));
        assert!(youtube_text_fallback_note(true, true).contains("无法解析"));
        assert!(youtube_text_fallback_note(false, false).contains("未找到字幕或简介"));
    }

    #[test]
    fn a_video_with_neither_yields_nothing() {
        assert!(youtube_content(&player(None, "   "), None, false).is_none());
    }

    #[test]
    fn the_caption_track_choice_prefers_chinese_then_english() {
        let mixed = json!({"captions": {"playerCaptionsTracklistRenderer": {"captionTracks": [
            {"languageCode": "fr", "baseUrl": "https://example.org/fr"},
            {"languageCode": "en", "baseUrl": "https://example.org/en"},
            {"languageCode": "zh-Hans", "baseUrl": "https://example.org/zh"},
        ]}}});
        assert_eq!(choose_caption_track(&mixed).as_deref(), Some("https://example.org/zh?fmt=vtt"));
        let no_chinese = json!({"captions": {"playerCaptionsTracklistRenderer": {"captionTracks": [
            {"languageCode": "fr", "baseUrl": "https://example.org/fr"},
            {"languageCode": "en", "baseUrl": "https://example.org/en"},
        ]}}});
        assert_eq!(choose_caption_track(&no_chinese).as_deref(), Some("https://example.org/en?fmt=vtt"));
        assert!(choose_caption_track(&player(None, "x")).is_none());
    }

    // T11-D. What an address yields decides whether an import stages bytes or
    // keeps text, so the decision is pinned separately from the transfer.
    fn kind(content_type: &str, address: &str) -> ImportKind {
        classify_import_body(content_type, &Url::parse(address).unwrap())
    }

    #[test]
    fn an_address_that_serves_a_pdf_is_a_pdf() {
        assert_eq!(kind("application/pdf", "https://example.org/paper"), ImportKind::Pdf);
        assert_eq!(kind("application/pdf; charset=binary", "https://example.org/paper"), ImportKind::Pdf);
        // A generic byte stream is still a PDF when the address says so.
        assert_eq!(kind("application/octet-stream", "https://example.org/paper.pdf"), ImportKind::Pdf);
        assert_eq!(kind("application/octet-stream", "https://example.org/PAPER.PDF?download=1"), ImportKind::Pdf);
    }

    #[test]
    fn a_page_is_text_and_anything_else_is_unsupported() {
        for content_type in ["text/html; charset=utf-8", "text/plain", "application/xhtml+xml", "text/vtt"] {
            assert_eq!(kind(content_type, "https://example.org/page"), ImportKind::Text, "{content_type}");
        }
        // A `.pdf` address that answers with a page is a login or error screen:
        // it stays a PDF so the extractor refuses it instead of importing it.
        assert_eq!(kind("text/html", "https://example.org/paper.pdf"), ImportKind::Pdf);
        for content_type in ["application/zip", "image/png", "audio/mpeg", ""] {
            assert_eq!(kind(content_type, "https://example.org/blob"), ImportKind::Unsupported, "{content_type}");
        }
    }

    #[test]
    fn a_refusal_names_the_declared_type_and_carries_its_own_code() {
        let import = not_a_page_or_pdf("application/zip; charset=binary");
        assert_eq!(import.code, "unsupported_content_type");
        assert!(import.message.contains("application/zip"), "{}", import.message);
        assert!(import.message.contains("不是网页或 PDF"), "{}", import.message);
        // The text-only caller still offers the route that does work for a PDF.
        let page = not_a_web_page("application/pdf");
        assert_eq!(page.code, "unsupported_content_type");
        assert!(page.message.contains("上传文件"), "{}", page.message);
        assert!(not_a_page_or_pdf("").message.contains("未知类型"));
        let large = content_too_large(50 * 1024 * 1024);
        assert_eq!(large.code, "content_too_large");
        assert!(large.message.contains("50 MB"), "{}", large.message);
    }
}
