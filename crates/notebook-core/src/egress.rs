//! Where data is allowed to go.
//!
//! Sending a recording, a chat turn, a document body or a podcast line off the
//! machine is a privacy decision, so it is a setting rather than an implicit
//! consequence of having configured a model provider. The default only permits
//! destinations that are provably on this machine, and every channel asks the
//! same question before it builds a request.
use crate::{ApiError, Result, store};
use axum::http::StatusCode;
use rusqlite::Connection;
use std::net::IpAddr;
use url::Url;

pub const LOCAL_ONLY: &str = "local_only";
pub const ALLOW_REMOTE: &str = "allow_remote";
/// The typed code carried by every refusal, whatever was at stake. Callers can
/// branch on it without matching user-facing text.
pub const EGRESS_BLOCKED: &str = "egress_blocked";
const SETTING: &str = "audio_egress_policy";

/// Which channel is about to leave the machine.
///
/// A typed channel instead of a label keeps each refusal specific about what it
/// was protecting, and keeps every call site honest about which one it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Chat,
    Embedding,
    Speech,
    Transcription,
    /// A search query leaving the machine. It deserved its own channel from the
    /// start: the refusal used to say "conversation content" while what actually
    /// left was the words the user typed into a search box.
    Search,
}

impl Channel {
    pub const ALL: [Self; 5] = [
        Self::Chat,
        Self::Embedding,
        Self::Speech,
        Self::Transcription,
        Self::Search,
    ];

    /// What would actually be read by the remote service, so the refusal can
    /// name it instead of talking about "data" in general.
    fn subject(self) -> &'static str {
        match self {
            Self::Chat => "对话内容",
            Self::Embedding => "资料正文",
            Self::Speech => "播客台词",
            Self::Transcription => "音频",
            Self::Search => "检索关键词",
        }
    }
}

/// Whether a destination is on this machine. Only loopback counts: a LAN address
/// still leaves the device, so it is treated as remote even though it is close.
pub fn is_local_destination(base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(base_url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    // `Url::host_str` keeps IPv6 in brackets, which `IpAddr` will not parse.
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

pub fn policy(db: &Connection) -> Result<String> {
    // Anything that is not the exact allow value stays local-only: a value that
    // arrived from an older build or a hand-edited file must never become an
    // implicit permission.
    Ok(store::get_setting(db, SETTING)?
        .filter(|value| value == ALLOW_REMOTE)
        .unwrap_or_else(|| LOCAL_ONLY.to_owned()))
}

pub fn set_policy(db: &Connection, value: &str) -> Result<String> {
    if !matches!(value, LOCAL_ONLY | ALLOW_REMOTE) {
        return Err(ApiError::validation("外发策略只接受 local_only 或 allow_remote"));
    }
    store::set_setting(db, SETTING, value)?;
    Ok(value.to_owned())
}

/// Refuses before any byte is sent. A remote destination under a local-only
/// policy must produce a typed error, not a request: call this as the first
/// statement of a provider call, before the request is even built.
pub fn check_egress(db: &Connection, channel: Channel, base_url: &str) -> Result<()> {
    if policy(db)? == ALLOW_REMOTE || is_local_destination(base_url) {
        return Ok(());
    }
    Err(ApiError {
        status: StatusCode::BAD_REQUEST,
        code: EGRESS_BLOCKED,
        message: format!(
            "当前外发策略为「仅本机」，不会把{}发送到远程模型服务。\
             如需使用远程服务，请先在设置中显式允许外发。",
            channel.subject()
        ),
    })
}

/// The transcription entry point introduced with T02-A, kept so existing
/// callers keep their original meaning now that the policy covers every
/// channel.
pub fn check_audio_egress(db: &Connection, base_url: &str) -> Result<()> {
    check_egress(db, Channel::Transcription, base_url)
}
