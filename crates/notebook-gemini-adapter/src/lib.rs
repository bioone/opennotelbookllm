use http::HeaderMap;
use serde_json::Value;

#[derive(Debug)]
pub enum Error {
    MissingProtocol,
}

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
    pub fn path(&self) -> &str { &self.path }
    pub fn body(&self) -> &Value { &self.body }
    pub fn headers(&self, _api_key: &str) -> Result<HeaderMap, Error> { Err(Error::MissingProtocol) }
}

pub struct ChatAnswer {
    pub text: String,
}

pub fn prepare_chat(
    _model: &str,
    _system: Option<&str>,
    _messages: &[Message<'_>],
    _max_output_tokens: Option<u32>,
) -> Result<Request, Error> {
    Err(Error::MissingProtocol)
}

pub fn parse_chat(_status: u16, _body: &[u8]) -> Result<ChatAnswer, Error> {
    Err(Error::MissingProtocol)
}
