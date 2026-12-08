//! Where recorded audio is allowed to go.
//!
//! Sending a recording off the machine is a privacy decision, so it is a setting
//! rather than an implicit consequence of having configured a model provider.
//! The default only permits destinations that are provably on this machine.
use crate::{ApiError, Result, store};
use rusqlite::Connection;
use std::net::IpAddr;
use url::Url;

pub const LOCAL_ONLY: &str = "local_only";
pub const ALLOW_REMOTE: &str = "allow_remote";
const SETTING: &str = "audio_egress_policy";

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
/// policy must produce an error, not a request.
pub fn check_audio_egress(db: &Connection, base_url: &str) -> Result<()> {
    if policy(db)? == ALLOW_REMOTE || is_local_destination(base_url) {
        return Ok(());
    }
    Err(ApiError::validation(
        "当前外发策略为「仅本机」，不会把音频发送到远程模型服务。\
         如需使用远程转写，请先在设置中显式允许音频外发。",
    ))
}
