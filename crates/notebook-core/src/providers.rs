use crate::{ApiError, AppState, Result, retrieval};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::net::{IpAddr, SocketAddr};
use url::Url;
mod streaming;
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
fn endpoint(provider: &Value, suffix: &str) -> String {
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
/// Configuration and credentials travel together for the lifetime of one request/job.
/// No Serialize/Debug implementation: credentials cannot accidentally enter API responses or logs.
#[derive(Clone)]
pub struct ProviderSnapshot {
    info: Value,
    secret: String,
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
        .cloned()
        .unwrap_or_default();
    Ok(ProviderSnapshot { info, secret })
}
async fn json_response(response: reqwest::Response) -> Result<Value> {
    check_status(&response)?;
    let bytes = bounded_bytes(response, 4 * 1024 * 1024).await?;
    serde_json::from_slice(&bytes).map_err(|_| {
        ApiError::provider("模型服务未返回有效 JSON，请检查 API 地址是否指向接口而不是网页")
    })
}
fn check_status(response: &reqwest::Response) -> Result<()> {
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
async fn bounded_bytes(response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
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
fn transport_error(error: reqwest::Error) -> ApiError {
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

async fn request_chat(
    state: &AppState,
    provider: &ProviderSnapshot,
    system: &str,
    messages: &[Value],
    output_budget: Option<usize>,
    response_mode: ChatResponse<'_>,
) -> Result<(String, Value)> {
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
        "ollama" => {
            let mut conversation = vec![json!({"role":"system","content":system})];
            conversation.extend_from_slice(messages);
            state.client.post(endpoint(provider,"api/chat")).json(&json!({"model":model,"messages":conversation,"stream":stream,"options":{"num_predict":output_limit}}))
        }
        "openai" => {
            let mut conversation = vec![json!({"role":"system","content":system})];
            conversation.extend_from_slice(messages);
            let mut body = json!({"model":model,"messages":conversation,"stream":stream});
            if let Some(limit) = output_budget {
                let official = Url::parse(provider["base_url"].as_str().unwrap_or_default())
                    .is_ok_and(|url| url.host_str() == Some("api.openai.com"));
                body[if official { "max_completion_tokens" } else { "max_tokens" }] = json!(limit);
            }
            let mut request = state
                .client
                .post(endpoint(provider, "chat/completions"))
                .json(&body);
            if !secret.is_empty() {
                request = request.bearer_auth(secret);
            }
            request
        }
        _ => return Err(ApiError::validation("不支持此模型提供商类型")),
    };
    let response = request.send().await.map_err(transport_error)?;
    if let ChatResponse::Stream(feed) = response_mode {
        check_status(&response)?;
        if let Some(protocol) = streaming::Protocol::from_response(kind, &response)? {
            return streaming::read(response, protocol, feed).await;
        }
        // Allow a single explicit JSON response without replaying the request.
    }
    let response = json_response(response).await?;
    streaming::check_buffered(kind, &response)?;
    let content = match kind {
        "anthropic" => text_content(&response["content"]),
        "ollama" => text_content(&response["message"]["content"]),
        _ => text_content(&response["choices"][0]["message"]["content"]),
    };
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
    Ok((clean, response.get("usage").cloned().unwrap_or(Value::Null)))
}
pub async fn embed(
    state: &AppState,
    provider: &ProviderSnapshot,
    texts: &[String],
) -> Result<Vec<Vec<f64>>> {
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
        "ollama" => state
            .client
            .post(endpoint(provider, "api/embed"))
            .json(&json!({"model":model,"input":texts})),
        _ => {
            return Err(ApiError::validation(
                "此提供商没有配置受支持的 embedding 接口；请选择 OpenAI 兼容服务或 Ollama",
            ));
        }
    };
    let response = json_response(request.send().await.map_err(transport_error)?).await?;
    let vectors = if kind == "ollama" {
        response["embeddings"]
            .as_array()
            .cloned()
            .ok_or_else(|| ApiError::provider("embedding 响应缺少 embeddings 数组"))?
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
pub async fn fetch_web(address: &str) -> Result<(String, String)> {
    let fetched = fetch_web_source(address).await?;
    Ok((fetched.text, fetched.url))
}

pub(crate) struct WebContent {
    pub text: String,
    pub url: String,
    pub title: Option<String>,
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

pub(crate) async fn fetch_web_source(address: &str) -> Result<WebContent> {
    let mut url = Url::parse(address).map_err(|_| ApiError::validation("网页地址无效"))?;
    for _ in 0..6 {
        validate_web_url(&url)?;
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
        let response = client
            .get(url.clone())
            .header("User-Agent", "OpenNotebookRust/0.1")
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
        if !content_type.starts_with("text/") && !content_type.contains("html") {
            return Err(ApiError::validation(
                "此地址不是文本网页；PDF 请下载后通过「导入文件」添加",
            ));
        }
        let bytes = bounded_bytes(response, 10 * 1024 * 1024).await?;
        let raw = String::from_utf8(bytes)
            .map_err(|_| ApiError::validation("网页不是 UTF-8 编码，请复制正文后以文本导入"))?;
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
            let selector = scraper::Selector::parse("article, main").expect("static selector");
            let body = scraper::Selector::parse("body").expect("static selector");
            let selected = html
                .select(&selector)
                .next()
                .or_else(|| html.select(&body).next());
            let mut text = String::new();
            if let Some(root) = selected {
                for node in root.descendants() {
                    if let scraper::node::Node::Text(value) = node.value() {
                        let ignored=node.ancestors().any(|a|matches!(a.value(),scraper::node::Node::Element(e) if matches!(e.name(),"script"|"style"|"noscript"|"nav"|"footer")));
                        if !ignored {
                            let piece = value.text.trim();
                            if !piece.is_empty() {
                                text.push_str(piece);
                                text.push('\n');
                            }
                        }
                    }
                }
            }
            text
        } else {
            raw
        };
        if text.trim().is_empty() {
            return Err(ApiError::validation(
                "网页没有可提取正文，可能需要 JavaScript 或登录；请复制正文导入",
            ));
        }
        return Ok(WebContent {
            text,
            url: url.to_string(),
            title,
        });
    }
    Err(ApiError::provider("网页重定向次数过多"))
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
            .insert(pid.clone(), "old-key-for-test".into());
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
                .insert(pid.clone(), "new-key-for-test".into());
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
