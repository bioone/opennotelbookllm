use http::{HeaderMap, HeaderValue, header::CONTENT_TYPE};
use serde_json::{Value, json};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("a Gemini API key is required")]
    MissingApiKey,
    #[error("invalid characters in the Gemini API key")]
    InvalidApiKey,
    #[error("invalid Gemini model name")]
    InvalidModel,
    #[error("Gemini returned HTTP {0}")]
    HttpStatus(u16),
    #[error("Gemini returned invalid JSON")]
    InvalidResponse,
    #[error("Gemini did not complete the response")]
    IncompleteResponse,
    #[error("Gemini returned no answer text")]
    EmptyResponse,
}

#[derive(Clone, Copy)]
pub enum Role {
    User,
    Assistant,
}

pub struct Message<'a> {
    pub role: Role,
    pub text: &'a str,
}

pub struct Request {
    path: String,
    body: Value,
}

impl Request {
    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn body(&self) -> &Value {
        &self.body
    }

    pub fn headers(&self, api_key: &str) -> Result<HeaderMap, Error> {
        let mut headers = HeaderMap::new();
        headers.insert("x-goog-api-key", api_key_header(api_key)?);
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        Ok(headers)
    }
}

pub struct ChatAnswer {
    pub text: String,
}

pub fn prepare_chat(
    model: &str,
    system: Option<&str>,
    messages: &[Message<'_>],
    max_output_tokens: Option<u32>,
) -> Result<Request, Error> {
    let model = model.trim().trim_start_matches("models/");
    if model.is_empty()
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(Error::InvalidModel);
    }
    Ok(Request {
        path: format!("/v1beta/{}:generateContent", model_path(model)),
        body: chat_body(
            system,
            messages.iter().map(|message| (message.role, message.text)),
            max_output_tokens.map(|tokens| tokens as usize),
        ),
    })
}

pub fn api_key_header(api_key: &str) -> Result<HeaderValue, Error> {
    let api_key = api_key.trim();
    if api_key.is_empty() {
        return Err(Error::MissingApiKey);
    }
    let mut header = HeaderValue::from_str(api_key).map_err(|_| Error::InvalidApiKey)?;
    header.set_sensitive(true);
    Ok(header)
}

pub fn model_path(model: &str) -> String {
    format!("models/{}", model.trim().trim_start_matches("models/"))
}

pub fn chat_body<T: AsRef<str>>(
    system: Option<&str>,
    messages: impl IntoIterator<Item = (Role, T)>,
    max_output_tokens: Option<usize>,
) -> Value {
    let contents: Vec<_> = messages
        .into_iter()
        .map(|(role, text)| {
            let role = match role {
                Role::User => "user",
                Role::Assistant => "model",
            };
            json!({"role": role, "parts": [{"text": text.as_ref()}]})
        })
        .collect();
    let mut body = json!({"contents": contents});
    if let Some(system) = system.filter(|text| !text.trim().is_empty()) {
        body["systemInstruction"] = json!({"parts": [{"text": system}]});
    }
    if let Some(tokens) = max_output_tokens {
        body["generationConfig"] = json!({"maxOutputTokens": tokens});
    }
    body
}

pub fn response_text(response: &Value) -> String {
    response["candidates"][0]["content"]["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["thought"] != true)
        .filter_map(|part| part["text"].as_str())
        .collect()
}

pub fn parse_chat(status: u16, body: &[u8]) -> Result<ChatAnswer, Error> {
    if !(200..300).contains(&status) {
        return Err(Error::HttpStatus(status));
    }
    let response: Value = serde_json::from_slice(body).map_err(|_| Error::InvalidResponse)?;
    let reason = &response["candidates"][0]["finishReason"];
    if !response["error"].is_null()
        || response["promptFeedback"]["blockReason"].is_string()
        || !(reason.is_null() || reason.as_str() == Some("STOP"))
    {
        return Err(Error::IncompleteResponse);
    }
    let text = response_text(&response);
    if text.trim().is_empty() {
        return Err(Error::EmptyResponse);
    }
    Ok(ChatAnswer { text })
}
