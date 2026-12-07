use notebook_gemini_adapter::{Error, Message, Request, Role, parse_chat, prepare_chat};
use reqwest::blocking::Client;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

struct Fixture {
    child: Child,
    port: u16,
    key: String,
}

impl Fixture {
    fn start(scenario: &str) -> Self {
        let mut child = Command::new("node")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture.mjs"))
            .arg(scenario)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("start the Node loopback fixture");
        let stdout = child.stdout.take().expect("fixture startup pipe");
        // Guard the child before inspecting the handshake; never print the handshake.
        let mut fixture = Self {
            child,
            port: 0,
            key: String::new(),
        };
        let mut line = String::new();
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("read fixture startup handshake");
        let handshake: Value = serde_json::from_str(&line).expect("invalid fixture handshake");
        fixture.port = handshake["port"]
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port != 0)
            .expect("missing fixture port");
        fixture.key = handshake["key"]
            .as_str()
            .expect("missing synthetic fixture key")
            .to_owned();
        fixture
    }

    fn exchange(&self, request: &Request) -> (u16, Vec<u8>) {
        let headers = request.headers(&self.key).expect("build Gemini headers");
        assert!(headers["x-goog-api-key"].is_sensitive());
        assert!(!format!("{headers:?}").contains(&self.key));
        // The transport in this suite can only access this fixture, without proxies or redirects.
        let response = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("build loopback client")
            .post(format!("http://127.0.0.1:{}{}", self.port, request.path()))
            .headers(headers)
            .json(request.body())
            .send()
            .expect("send fixture request");
        let status = response.status().as_u16();
        let bytes = response.bytes().expect("read fixture response");
        (status, bytes.to_vec())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn generates_native_multiturn_chat() {
    let fixture = Fixture::start("chat");
    let request = prepare_chat(
        "models/gemini-2.5-flash",
        Some("仅回答合成资料。"),
        &[
            Message {
                role: Role::User,
                text: "第一问",
            },
            Message {
                role: Role::Assistant,
                text: "第一答",
            },
            Message {
                role: Role::User,
                text: "第二问？",
            },
        ],
        Some(128),
    )
    .expect("build native chat request");
    let (status, body) = fixture.exchange(&request);
    assert_eq!(status, 200, "fixture rejected the native chat request");
    let answer = parse_chat(status, &body).expect("parse native chat response");
    assert_eq!(answer.text, "合成结果。\nSecond part.");
}

#[test]
fn rejects_truncated_or_blocked_answers() {
    let truncated = br#"{"candidates":[{"finishReason":"MAX_TOKENS","content":{"parts":[{"text":"partial"}]}}]}"#;
    let blocked = br#"{"promptFeedback":{"blockReason":"SAFETY"}}"#;
    for body in [&truncated[..], &blocked[..]] {
        assert!(matches!(
            parse_chat(200, body),
            Err(Error::IncompleteResponse)
        ));
    }
}
