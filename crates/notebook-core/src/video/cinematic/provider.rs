//! Gemini Omni's synchronous Interactions API and its inline video response.
use crate::{ApiError, AppState, Result, egress, providers};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) const MODEL_ID: &str = "gemini-omni-1.2-flash";
const MAX_REFERENCE_BYTES: usize = 2 * 1024 * 1024;
const MAX_VIDEO_BYTES: usize = 16 * 1024 * 1024;
const MAX_VIDEO_BASE64: usize = MAX_VIDEO_BYTES.div_ceil(3) * 4;
// The response can include the original user input alongside the generated clip.
const MAX_RESPONSE_BYTES: usize =
    MAX_VIDEO_BASE64 + MAX_REFERENCE_BYTES.div_ceil(3) * 4 + 256 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReferenceImage {
    pub mime_type: String,
    pub data_base64: String,
}

fn connection_key(provider: &providers::ProviderSnapshot) -> Result<reqwest::header::HeaderValue> {
    if provider["kind"].as_str() != Some("gemini") {
        return Err(ApiError::validation(
            "电影式视频需要配置支持 Gemini Omni 的 Google Gemini 连接",
        ));
    }
    providers::validate_base_url(provider["base_url"].as_str().unwrap_or_default())?;
    provider.gemini_key_header()
}

pub(super) fn validate_connection(provider: &providers::ProviderSnapshot) -> Result<()> {
    connection_key(provider).map(|_| ())
}

pub(super) fn validate_reference_image(reference: &ReferenceImage) -> Result<()> {
    if reference.data_base64.len() > MAX_REFERENCE_BYTES.div_ceil(3) * 4 {
        return Err(ApiError::validation("参考图超过 2 MiB"));
    }
    let bytes = BASE64
        .decode(&reference.data_base64)
        .map_err(|_| ApiError::validation("参考图的 Base64 编码无效"))?;
    if bytes.len() > MAX_REFERENCE_BYTES {
        return Err(ApiError::validation("参考图超过 2 MiB"));
    }
    let valid = match reference.mime_type.as_str() {
        "image/png" => bytes.len() >= 33 && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR"),
        "image/jpeg" => bytes.len() >= 4 && bytes.starts_with(b"\xff\xd8\xff"),
        _ => false,
    };
    if !valid {
        return Err(ApiError::validation(
            "参考图须为图像类型与文件内容一致的 PNG 或 JPEG",
        ));
    }
    Ok(())
}

fn request_body(prompt: &str, reference: Option<&ReferenceImage>) -> Value {
    let input = match reference {
        Some(image) => json!([
            {"type": "image", "mime_type": image.mime_type, "data": image.data_base64},
            {"type": "text", "text": prompt}
        ]),
        None => json!(prompt),
    };
    json!({
        "model": MODEL_ID,
        "input": input,
        "background": false,
        "stream": false,
        "store": false,
        "response_format": {
            "type": "video",
            "resolution": "720p",
            "duration": "6s",
            "aspect_ratio": "16:9"
        }
    })
}

fn decode_clip(response: &Value) -> Result<Vec<u8>> {
    if response["status"].as_str() != Some("completed") {
        return Err(ApiError::provider("Gemini Omni 未返回已经完成的视频镜头"));
    }
    // The raw REST API puts model output in steps. Only those steps can supply video.
    let mut videos = response["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|step| step["type"] == "model_output")
        .filter_map(|step| step["content"].as_array())
        .flatten()
        .filter(|part| part["type"] == "video");
    let video = videos
        .next()
        .filter(|part| part["mime_type"] == "video/mp4" && part["uri"].is_null())
        .ok_or_else(|| ApiError::provider("Gemini Omni 未返回内联 MP4 镜头"))?;
    if videos.next().is_some() {
        return Err(ApiError::provider("Gemini Omni 为同一镜头返回了多个视频"));
    }
    let encoded = video["data"]
        .as_str()
        .filter(|data| !data.is_empty() && data.len() <= MAX_VIDEO_BASE64)
        .ok_or_else(|| ApiError::provider("Gemini Omni 返回的 MP4 数据缺失或超出大小限制"))?;
    let bytes = BASE64
        .decode(encoded)
        .map_err(|_| ApiError::provider("Gemini Omni 返回的 MP4 编码无效"))?;
    if bytes.len() > MAX_VIDEO_BYTES || !has_mp4_file_type(&bytes) {
        return Err(ApiError::provider(
            "Gemini Omni 返回的视频缺少有效的 MP4 文件头或超过大小限制",
        ));
    }
    Ok(bytes)
}

fn has_mp4_file_type(bytes: &[u8]) -> bool {
    let Some(size) = bytes
        .get(..4)
        .and_then(|head| <[u8; 4]>::try_from(head).ok())
    else {
        return false;
    };
    let size = u32::from_be_bytes(size) as usize;
    (16..=bytes.len()).contains(&size) && bytes.get(4..8) == Some(b"ftyp")
}

pub(super) async fn generate_clip(
    state: &AppState,
    provider: &providers::ProviderSnapshot,
    prompt: &str,
    reference: Option<&ReferenceImage>,
) -> Result<Vec<u8>> {
    egress::decide_at(
        state,
        egress::Egress::Content(egress::Channel::VisualGeneration),
        provider["base_url"].as_str().unwrap_or_default(),
    )
    .await?;
    let key = connection_key(provider)?;
    if let Some(reference) = reference {
        validate_reference_image(reference)?;
    }
    // Use the configured Gemini base and the shared redirect-free, retry-free client.
    let request = state
        .client
        .post(providers::endpoint(provider, "interactions"))
        .header("x-goog-api-key", key)
        .json(&request_body(prompt, reference));
    providers::media::dispatch(
        state,
        provider,
        providers::media::Media::Video { model: MODEL_ID },
        request,
        MAX_RESPONSE_BYTES,
        |bytes, meter| {
            let response = providers::media::decode_json(
                &bytes,
                meter,
                "gemini",
                "Gemini Omni 返回的 Interactions 响应不是有效 JSON",
            )?;
            decode_clip(&response)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_stateless_six_second_request_with_only_the_supplied_reference() {
        let input = "One wide tracking shot.";
        let body = request_body(input, None);
        assert_eq!(body["model"], MODEL_ID);
        assert_eq!(body["input"], input);
        assert_eq!(body["store"], false);
        assert_eq!(body["background"], false);
        assert_eq!(body["stream"], false);
        assert_eq!(
            body["response_format"],
            json!({"type": "video", "resolution": "720p", "duration": "6s", "aspect_ratio": "16:9"})
        );
        let reference = ReferenceImage {
            mime_type: "image/jpeg".into(),
            data_base64: "inline".into(),
        };
        assert_eq!(
            request_body(input, Some(&reference))["input"],
            json!([
                {"type": "image", "data": "inline", "mime_type": "image/jpeg"},
                {"type": "text", "text": input}
            ])
        );
    }

    #[test]
    fn accepts_only_inline_mp4_from_completed_rest_model_output() {
        let header = b"\0\0\0\x14ftypisom\0\0\0\0isom";
        let mut response = json!({
            "status": "completed",
            "steps": [
                {"type": "user_input", "content": [{"type": "text", "text": "prompt"}]},
                {"type": "model_output", "content": [
                    {"type": "video", "mime_type": "video/mp4", "data": BASE64.encode(header)}
                ]}
            ]
        });
        assert_eq!(decode_clip(&response).unwrap(), header);
        let mut pending = response.clone();
        pending["status"] = json!("in_progress");
        assert!(decode_clip(&pending).is_err());
        response["steps"][1]["content"][0] = json!({
            "type": "video", "mime_type": "video/mp4", "uri": "https://example.invalid/clip.mp4"
        });
        assert!(decode_clip(&response).is_err());
        response["steps"][1]["content"][0] = json!({
            "type": "video", "mime_type": "video/mp4", "data": BASE64.encode("not an MP4")
        });
        assert!(decode_clip(&response).is_err());
    }
}
