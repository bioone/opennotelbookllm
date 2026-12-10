//! Where data is allowed to go.
//!
//! Sending a recording, a chat turn, a document body or a podcast line off the
//! machine is a privacy decision, so it is a setting rather than an implicit
//! consequence of having configured a model provider. The default only permits
//! destinations that are provably on this machine, and every channel asks the
//! same question before it builds a request.
//!
//! Not every request that leaves is a channel. Listing a configured service's
//! models, testing that connection and opening a page the user named carry none
//! of the user's material, so the policy has nothing to decide about them. That
//! is a typed class here rather than a comment, because "the policy covers five
//! channels" is exactly the sentence that makes a reader assume the next call
//! site is covered too.
use crate::{ApiError, AppState, Result, store};
use axum::http::StatusCode;
use rusqlite::Connection;
use std::net::IpAddr;
use url::Url;

pub const LOCAL_ONLY: &str = "local_only";
pub const ALLOW_REMOTE: &str = "allow_remote";
/// The typed code carried by every refusal, whatever was at stake. Callers can
/// branch on it without matching user-facing text.
pub const EGRESS_BLOCKED: &str = "egress_blocked";
/// The refusal of a fetch that would open an address the application chose
/// itself. It is deliberately not [`EGRESS_BLOCKED`]: no policy value would let
/// this request out, so a screen that offers the policy switch would offer the
/// wrong fix.
pub const FETCH_NOT_USER_NAMED: &str = "fetch_not_user_named";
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
    VisualGeneration,
    VisualQuestion,
    /// Naming the subject of a source. It sends the title and the start of the
    /// body, which is material rather than an address, so a source whose body
    /// may not leave must not be classified either.
    Classification,
}

/// What a request would actually send. It is data instead of prose so a test can
/// assert the classification, and so a refusal or an analysis surface can say
/// what was at stake without knowing anything about the call site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payload {
    /// The user's own material, named by the channel's subject.
    Material(&'static str),
    /// The address the user typed in the request being served, plus the
    /// credential they pasted next to it — and nothing else.
    AddressAndCredential,
    /// The address the user asked to open: no credential, no material.
    Address,
}

/// A departure the content policy has no jurisdiction over, because it carries
/// none of the user's material. Each one is still a decision: the class is
/// declared where the request is built, and what it sends is asserted on the
/// wire instead of assumed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Directed {
    /// Listing the models a configured service offers, or testing that
    /// connection. This is the one thing the settings screen cannot do without —
    /// a remote connection is configured by asking it something — so refusing it
    /// under the default policy would make the setting unusable while telling
    /// the user nothing they had not just typed themselves.
    Probe,
    /// Opening a page the user named: pasted into the request being served,
    /// submitted as an import item, or the address of a source they asked to
    /// refresh. What leaves is that address, and no credential ever rides along.
    UserNamedFetch,
    /// A fetch that would *begin* at an address the application chose itself — a
    /// model's suggestion, or a link scraped out of another page. Picking an
    /// address is not a naming act, so this class is refused before a request
    /// exists. It is the boundary that keeps [`Self::UserNamedFetch`] an
    /// exemption with a reason rather than a blanket one: addresses reached
    /// inside a page the user did name (its redirects, its own caption track)
    /// stay inside that fetch and keep its class.
    AppChosenFetch,
}

/// Every outbound request belongs to exactly one of two classes, and the class
/// decides which rule applies to it. Naming the class as a type is what keeps
/// the two honest: a content call cannot be dressed up as a directed one, and a
/// directed call cannot quietly carry material.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Egress {
    /// The remote service would read the user's own material.
    Content(Channel),
    /// The request carries only a destination the user named, so the policy has
    /// nothing to decide.
    Directed(Directed),
}

/// The typed answer to "may this leave the machine", so that every call site
/// can tell which rule let it out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The policy permits this departure.
    Allowed,
    /// No policy decision applies, and the class says why.
    Exempt(Directed),
}

impl Channel {
    pub const ALL: [Self; 8] = [
        Self::Chat,
        Self::Embedding,
        Self::Speech,
        Self::Transcription,
        Self::Search,
        Self::VisualGeneration,
        Self::VisualQuestion,
        Self::Classification,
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
            Self::VisualGeneration => "电影式视频提示词或参考图",
            Self::VisualQuestion => "当前图片或 PDF 页面快照及提问",
            Self::Classification => "资料标题与正文开头",
        }
    }

    pub fn payload(self) -> Payload {
        Payload::Material(self.subject())
    }
}

impl Directed {
    pub const ALL: [Self; 3] = [Self::Probe, Self::UserNamedFetch, Self::AppChosenFetch];

    pub fn payload(self) -> Payload {
        match self {
            Self::Probe => Payload::AddressAndCredential,
            Self::UserNamedFetch | Self::AppChosenFetch => Payload::Address,
        }
    }

    /// The sentence that says what goes out and why the policy does not decide
    /// it. It is data rather than a comment so that "only the address and the
    /// credential leave" is a statement the code can be held to, and it doubles
    /// as the refusal text of [`Self::AppChosenFetch`].
    pub fn reason(self) -> &'static str {
        match self {
            Self::Probe => {
                "只把你刚填写的服务地址与凭据发到该地址，不含资料正文、对话内容或音频：\
                 这是在配置这条连接本身，所以「仅本机」不拦它。"
            }
            Self::UserNamedFetch => "只把你点名的网页地址发出去，不含资料内容，也不带任何凭据。",
            Self::AppChosenFetch => {
                "只有你点名的地址才会被打开：这个地址来自应用自身，不是你的请求，\
                 所以不会发出任何请求。"
            }
        }
    }
}

impl Egress {
    pub fn payload(self) -> Payload {
        match self {
            Self::Content(channel) => channel.payload(),
            Self::Directed(directed) => directed.payload(),
        }
    }

    /// Whether the content policy decides this departure. Only material is the
    /// policy's business; a directed departure is decided by its class, and a
    /// reader that finds `false` here is looking at a statement, not a gap.
    pub fn is_policy_gated(self) -> bool {
        matches!(self, Self::Content(_))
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

fn refusal(channel: Channel) -> ApiError {
    ApiError {
        status: StatusCode::BAD_REQUEST,
        code: EGRESS_BLOCKED,
        message: format!(
            "当前外发策略为「仅本机」，不会把{}发送到远程模型服务。\
             如需使用远程服务，请先在设置中显式允许外发。",
            channel.subject()
        ),
    }
}

fn app_chosen_refusal() -> ApiError {
    ApiError {
        status: StatusCode::BAD_REQUEST,
        code: FETCH_NOT_USER_NAMED,
        message: Directed::AppChosenFetch.reason().to_owned(),
    }
}

/// The one decision point for every outbound request, taken before the request
/// is built.
///
/// A content channel is refused unless the policy allows it or the destination
/// is provably on this machine. A directed departure is decided by its class
/// instead: the verdict records which rule let it out, and an address the
/// application chose for itself is refused with its own code.
pub fn decide(db: &Connection, egress: Egress, destination: &str) -> Result<Verdict> {
    match egress {
        Egress::Directed(Directed::AppChosenFetch) => Err(app_chosen_refusal()),
        Egress::Directed(directed) => Ok(Verdict::Exempt(directed)),
        Egress::Content(channel) => {
            if policy(db)? == ALLOW_REMOTE || is_local_destination(destination) {
                Ok(Verdict::Allowed)
            } else {
                Err(refusal(channel))
            }
        }
    }
}

/// The same decision for a call site that has the shared state rather than a
/// connection of its own.
pub async fn decide_at(state: &AppState, egress: Egress, destination: &str) -> Result<Verdict> {
    let destination = destination.to_owned();
    state
        .db_read(move |db| decide(db, egress, &destination))
        .await
}

/// Refuses before any byte is sent. A remote destination under a local-only
/// policy must produce a typed error, not a request: call this as the first
/// statement of a provider call, before the request is even built.
pub fn check_egress(db: &Connection, channel: Channel, base_url: &str) -> Result<()> {
    decide(db, Egress::Content(channel), base_url).map(|_| ())
}

/// The transcription entry point introduced with T02-A, kept so existing
/// callers keep their original meaning now that the policy covers every
/// channel.
pub fn check_audio_egress(db: &Connection, base_url: &str) -> Result<()> {
    check_egress(db, Channel::Transcription, base_url)
}
