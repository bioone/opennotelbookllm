//! Dispatch one validated media request. Callers keep protocol formatting,
//! scoped input checks, and the channel-specific egress decision.
use super::{ProviderSnapshot, bounded_bytes, check_status, transport_error};
use crate::{ApiError, AppState, Result, usage_ledger};
use serde_json::Value;

pub(crate) enum Media<'a> {
    Vision { model: &'a str, output_limit: usize },
    Video { model: &'a str },
    Speech { characters: usize },
}

impl Media<'_> {
    fn validate(&self, provider: &ProviderSnapshot) -> Result<()> {
        let kind = provider["kind"].as_str().unwrap_or_default();
        match self {
            Self::Vision { model, .. }
                if matches!(kind, "gemini" | "openai") && !model.trim().is_empty() =>
            {
                Ok(())
            }
            Self::Video { model } if kind == "gemini" && !model.trim().is_empty() => Ok(()),
            Self::Speech { .. } => super::check_speech_provider(provider),
            Self::Vision { .. } => Err(ApiError::validation(
                "视觉问答需要支持图像输入的 Gemini 或 OpenAI 兼容连接",
            )),
            Self::Video { .. } => Err(ApiError::validation(
                "电影式视频需要支持视频生成的 Gemini 连接",
            )),
        }
    }

    fn spec(&self) -> (&'static str, &str, Option<usize>, Option<usize>) {
        match self {
            Self::Vision {
                model,
                output_limit,
            } => ("vision", model, Some(*output_limit), None),
            Self::Video { model } => ("video", model, None, None),
            Self::Speech { characters } => ("speech", super::SPEECH_MODEL, None, Some(*characters)),
        }
    }
}

pub(crate) async fn dispatch<T>(
    state: &AppState,
    provider: &ProviderSnapshot,
    media: Media<'_>,
    request: reqwest::RequestBuilder,
    max_bytes: usize,
    decode: impl FnOnce(Vec<u8>, Option<&mut usage_ledger::Meter>) -> Result<T>,
) -> Result<T> {
    media.validate(provider)?;
    let request = request.build().map_err(transport_error)?;
    let (capability, model, limit, chars) = media.spec();
    let mut meter =
        usage_ledger::reserve_media(state, provider, capability, model, limit, chars).await?;
    // A transport interruption may follow delivery. Leaving the reservation
    // unknown prevents refunding, or retrying, a possibly charged operation.
    let response = state
        .client
        .execute(request)
        .await
        .map_err(transport_error)?;
    let result = async {
        check_status(&response)?;
        let bytes = bounded_bytes(response, max_bytes).await?;
        decode(bytes, meter.as_mut())
    }
    .await;
    if let Some(meter) = meter {
        meter.finish(state, result.is_ok(), None).await?;
    }
    result
}

pub(crate) fn decode_json(
    bytes: &[u8],
    meter: Option<&mut usage_ledger::Meter>,
    kind: &str,
    invalid: &str,
) -> Result<Value> {
    let response = serde_json::from_slice(bytes).map_err(|_| ApiError::provider(invalid))?;
    if let Some(meter) = meter {
        meter.observe(kind, &response);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn incompatible_media_adapters_fail_before_dispatch() {
        let connection = |kind: &str| ProviderSnapshot {
            info: json!({ "kind": kind }),
            secret: String::new(),
        };
        let vision = Media::Vision {
            model: "fixture",
            output_limit: 512,
        };
        let speech = Media::Speech { characters: 30 };
        let video = Media::Video { model: "fixture" };
        assert!(vision.validate(&connection("ollama")).is_err());
        assert!(vision.validate(&connection("openai")).is_ok());
        assert!(speech.validate(&connection("gemini")).is_err());
        assert!(speech.validate(&connection("openai")).is_ok());
        assert!(video.validate(&connection("openai")).is_err());
        assert!(video.validate(&connection("gemini")).is_ok());
    }
}
