//! Admit exact standalone originals or a bounded PDF reader capture.
use super::{
    provider,
    store::{self, Capture, Detail, Image, Kind, Region, Scope},
};
use crate::{ApiError, AppState, Result, jobs, providers, source_imports};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const MAX_DIMENSION: u32 = 4096;
const MAX_PIXELS: u64 = 16_000_000;
const MAX_PDF_BYTES: u64 = 50 * 1024 * 1024;

fn bad_image() -> ApiError {
    ApiError::validation(
        "图像须是 8 MB 以内的 PNG 或 JPEG，边长不超过 4096 像素且总像素不超过 1600 万",
    )
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut chunks = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n")?;
    let mut dimensions = None;
    let mut data = false;
    while let Some(header) = chunks.get(..8) {
        let length = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let (body, rest) = chunks[8..].split_at_checked(length)?;
        chunks = rest.get(4..)?;
        match &header[4..] {
            b"IHDR" if dimensions.is_none() && body.len() == 13 => {
                dimensions = Some((
                    u32::from_be_bytes(body[..4].try_into().ok()?),
                    u32::from_be_bytes(body[4..8].try_into().ok()?),
                ));
            }
            b"IHDR" => return None,
            b"IDAT" if dimensions.is_some() => data |= !body.is_empty(),
            b"IEND" if data && body.is_empty() && chunks.is_empty() => return dimensions,
            b"IEND" => return None,
            _ if dimensions.is_some() => {}
            _ => return None,
        }
    }
    None
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut segments = bytes
        .strip_prefix(&[0xff, 0xd8])?
        .strip_suffix(&[0xff, 0xd9])?;
    let mut dimensions = None;
    while !segments.is_empty() {
        segments = segments.strip_prefix(&[0xff])?;
        while let Some(rest) = segments.strip_prefix(&[0xff]) {
            segments = rest;
        }
        let (&marker, rest) = segments.split_first()?;
        let length = u16::from_be_bytes(rest.get(..2)?.try_into().ok()?) as usize;
        if length < 2 {
            return None;
        }
        let (payload, next) = rest.split_at_checked(length)?;
        let body = payload.get(2..)?;
        if matches!(marker,0xc0..=0xc3|0xc5..=0xc7|0xc9..=0xcb|0xcd..=0xcf) {
            if dimensions.is_some() {
                return None;
            }
            let height = u16::from_be_bytes(body.get(1..3)?.try_into().ok()?);
            let width = u16::from_be_bytes(body.get(3..5)?.try_into().ok()?);
            dimensions = Some((u32::from(width), u32::from(height)));
        } else if marker == 0xda {
            return if next.is_empty() { None } else { dimensions };
        }
        segments = next;
    }
    None
}

pub(super) fn admit_image(bytes: Vec<u8>, expected_mime: Option<&str>) -> Result<Image> {
    if bytes.is_empty() || bytes.len() > provider::MAX_IMAGE_BYTES {
        return Err(bad_image());
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else {
        "image/jpeg"
    };
    if expected_mime.is_some_and(|expected| expected != mime) {
        return Err(bad_image());
    }
    let (width, height) = if mime == "image/png" {
        png_dimensions(&bytes)
    } else {
        jpeg_dimensions(&bytes)
    }
    .ok_or_else(bad_image)?;
    if !(1..=MAX_DIMENSION).contains(&width)
        || !(1..=MAX_DIMENSION).contains(&height)
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err(bad_image());
    }
    Ok(Image {
        sha256: format!("{:x}", Sha256::digest(&bytes)),
        mime_type: mime.into(),
        width,
        height,
        bytes,
    })
}

fn original_changed() -> ApiError {
    jobs::conflict("资料的原件或所属笔记本已变化，请重新打开资料后再提问")
}

fn standalone(db: &Connection, assets: &Path, notebook: &str, scope: &Scope) -> Result<Image> {
    let original = source_imports::verified_image(
        db,
        assets,
        notebook,
        &scope.source_id,
        provider::MAX_IMAGE_BYTES as u64,
    )?
    .ok_or_else(|| ApiError::validation("这份资料没有经校验的 PNG 或 JPEG 原件"))?;
    let image = admit_image(original.bytes, Some(original.mime_type))?;
    if image.sha256 != original.digest
        || original.source_id != scope.source_id
        || original.title != scope.source_title
        || original.version_id != scope.version_id
    {
        return Err(original_changed());
    }
    Ok(image)
}

fn digest_format(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn pdf_digest(assets: &Path, scope: &Scope) -> Result<String> {
    let canonical = uuid::Uuid::parse_str(&scope.source_id)
        .is_ok_and(|uuid| uuid.to_string() == scope.source_id);
    let known = scope
        .identity
        .strip_prefix(crate::store::PDF_BYTES_PREFIX)
        .filter(|digest| digest_format(digest));
    let expected = known
        .filter(|_| scope.kind == "pdf" && canonical)
        .ok_or_else(|| ApiError::validation("这份 PDF 没有经校验的原件"))?;
    let bad = || ApiError::validation("这份 PDF 原件缺失、路径有变或超过大小限制");
    let root = assets
        .parent()
        .ok_or_else(bad)?
        .canonicalize()
        .map_err(|_| bad())?
        .join("assets");
    if !fs::symlink_metadata(&root).is_ok_and(|entry| entry.file_type().is_dir())
        || root.canonicalize().ok().as_ref() != Some(&root)
    {
        return Err(bad());
    }
    let file = root.join(format!("{}.pdf", scope.source_id));
    if !fs::symlink_metadata(&file).is_ok_and(|entry| {
        entry.file_type().is_file() && (1..=MAX_PDF_BYTES).contains(&entry.len())
    }) || file.canonicalize().ok().as_ref() != Some(&file)
    {
        return Err(bad());
    }
    if source_imports::raw_digest(&file).map_err(|_| bad())? != expected {
        return Err(original_changed());
    }
    Ok(expected.to_owned())
}

fn valid_region(region: Region) -> bool {
    [region.x, region.y, region.width, region.height]
        .into_iter()
        .all(|value| value.is_finite() && (0.0..=1.0).contains(&value))
        && region.width > 0.0
        && region.height > 0.0
        && region.x + region.width <= 1.0 + f64::EPSILON
        && region.y + region.height <= 1.0 + f64::EPSILON
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Question {
    question: String,
    provider_id: Option<String>,
    page: Option<i64>,
    region: Option<Region>,
    image_base64: Option<String>,
    original_sha256: Option<String>,
}

fn prepare(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    source: &str,
    body: &mut Question,
) -> Result<(Scope, Capture)> {
    let tx = db.unchecked_transaction()?;
    let scope = store::scope(&tx, notebook, source)?;
    let capture = if scope.kind == "pdf" {
        let Some(page) = body.page.filter(|&page| page > 0) else {
            return Err(ApiError::validation("请先选择 PDF 页，再截取该页图像"));
        };
        if !store::has_page(&tx, source, page)? {
            return Err(ApiError::validation("所选页码不在当前 PDF 中"));
        }
        if body.region.is_some_and(|region| !valid_region(region)) {
            return Err(ApiError::validation("选区应位于该页的可见范围内"));
        }
        let original_sha256 = pdf_digest(assets, &scope)?;
        if body.original_sha256.as_deref() != Some(original_sha256.as_str()) {
            return Err(original_changed());
        }
        let data = body
            .image_base64
            .take()
            .filter(|value| {
                !value.is_empty() && value.len() <= provider::MAX_IMAGE_BYTES.div_ceil(3) * 4
            })
            .ok_or_else(bad_image)?;
        let bytes = BASE64.decode(data).map_err(|_| bad_image())?;
        let image = admit_image(bytes, Some("image/png"))?;
        Capture {
            kind: Kind::Pdf,
            page: Some(page),
            region: body.region,
            original_sha256,
            image,
        }
    } else {
        if body.page.is_some()
            || body.region.is_some()
            || body.image_base64.is_some()
            || body.original_sha256.is_some()
        {
            return Err(ApiError::validation(
                "独立图片只使用已保存的原件，不能替换或附加截取内容",
            ));
        }
        let image = standalone(&tx, assets, notebook, &scope)?;
        Capture {
            kind: Kind::Image,
            page: None,
            region: None,
            original_sha256: image.sha256.clone(),
            image,
        }
    };
    store::ensure_capacity(&tx, notebook, &capture.image)?;
    Ok((scope, capture))
}

fn recheck(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    expected: &Scope,
    capture: &Capture,
) -> Result<()> {
    let current =
        store::scope(db, notebook, &expected.source_id).map_err(|_| original_changed())?;
    if &current != expected {
        return Err(original_changed());
    }
    let actual = match capture.kind {
        Kind::Image => standalone(db, assets, notebook, &current)?.sha256,
        Kind::Pdf => {
            let page = capture.page.ok_or_else(original_changed)?;
            if !store::has_page(db, &current.source_id, page)? {
                return Err(original_changed());
            }
            pdf_digest(assets, &current)?
        }
    };
    if actual != capture.original_sha256 {
        return Err(original_changed());
    }
    Ok(())
}

pub(super) async fn ask(
    state: AppState,
    notebook: String,
    source: String,
    mut body: Question,
    ticket: crate::studio_jobs::Ticket,
) -> Result<Detail> {
    let question = body.question.trim().to_owned();
    if question.is_empty() || question.chars().count() > 1_000 || question.contains('\0') {
        return Err(ApiError::validation("图像问题须为 1 至 1000 个字符"));
    }
    let provider_id = body.provider_id.take();
    if provider_id
        .as_deref()
        .is_some_and(|id| id.trim().is_empty() || id.chars().count() > 100 || id.contains('\0'))
    {
        return Err(ApiError::validation("视觉模型连接 ID 无效"));
    }
    let (book, assets) = (notebook.clone(), state.assets.clone());
    let (scope, capture) = state
        .db_read(move |db| prepare(db, &assets, &book, &source, &mut body))
        .await?;
    let provider = providers::snapshot(&state, provider_id).await?;
    let (book, assets) = (notebook.clone(), state.assets.clone());
    // Carry the same admitted capture across the final pre-dispatch check.
    let (scope, capture) = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            recheck(&tx, &assets, &book, &scope, &capture)?;
            store::ensure_capacity(&tx, &book, &capture.image)?;
            Ok((scope, capture))
        })
        .await?;
    let reply = provider::answer_image(
        &state,
        &provider,
        &question,
        &capture.image.mime_type,
        &capture.image.bytes,
    )
    .await?;
    let assets = state.assets.clone();
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            recheck(&tx, &assets, &notebook, &scope, &capture)?;
            let answer = store::save(&tx, &notebook, &scope, question, reply, capture)?;
            ticket.publish(&tx, &answer.summary.id, None)?;
            tx.commit()?;
            Ok(answer)
        })
        .await
}

pub(super) async fn original(state: AppState, notebook: String, source: String) -> Result<Value> {
    let assets = state.assets.clone();
    let image = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let scope = store::scope(&tx, &notebook, &source)?;
            standalone(&tx, &assets, &notebook, &scope)
        })
        .await?;
    Ok(json!({
        "data_base64":BASE64.encode(image.bytes),"mime_type":image.mime_type,
        "sha256":image.sha256,"width":image.width,"height":image.height,
    }))
}

fn open_current(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    saved: &store::SavedEvidence,
) -> Result<bool> {
    let source = &saved.summary.source_id;
    let scope = match store::scope(db, notebook, source) {
        Ok(scope) => scope,
        Err(error) if error.code == "not_found" => return Ok(false),
        Err(error) => return Err(error),
    };
    if scope.link_revision != saved.link_revision
        || scope.source_revision != saved.source_revision
        || scope.version_id != saved.version_id
        || scope.source_title != saved.summary.source_title
    {
        return Ok(false);
    }
    let actual = match saved.summary.kind {
        Kind::Image => standalone(db, assets, notebook, &scope).map(|image| image.sha256),
        Kind::Pdf => {
            let Some(page) = saved.summary.page else {
                return Ok(false);
            };
            if !store::has_page(db, source, page)? {
                return Ok(false);
            }
            pdf_digest(assets, &scope)
        }
    };
    Ok(actual.is_ok_and(|hash| hash == saved.original_sha256))
}

pub(super) async fn evidence(state: AppState, notebook: String, answer: String) -> Result<Value> {
    let assets = state.assets.clone();
    let (saved, open) = state
        .db_read(move |db| {
            let tx = db.unchecked_transaction()?;
            let saved = store::evidence(&tx, &notebook, &answer)?;
            let open = open_current(&tx, &assets, &notebook, &saved)?;
            Ok((saved, open))
        })
        .await?;
    let image = admit_image(saved.image.bytes, Some(&saved.image.mime_type))?;
    if image.sha256 != saved.image.sha256
        || image.width != saved.image.width
        || image.height != saved.image.height
    {
        return Err(ApiError::internal("已保存的图像证据与摘要或尺寸不符"));
    }
    let summary = saved.summary;
    let mut value = json!({
        "id":summary.id,"source_id":summary.source_id,"source_title":summary.source_title,"kind":summary.kind,
        "data_base64":BASE64.encode(image.bytes),"mime_type":image.mime_type,
        "width":image.width,"height":image.height,"sha256":image.sha256,
        "original_sha256":saved.original_sha256,"open_current":open,
    });
    if let Some(page) = summary.page {
        value["page"] = json!(page);
    }
    if let Some(region) = summary.region {
        value["region"] = json!(region);
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_partial_png_or_out_of_bounds_region_is_refused() {
        assert!(admit_image(b"\x89PNG\r\n\x1a\n".to_vec(), Some("image/png")).is_err());
        assert!(valid_region(Region {
            x: 0.1,
            y: 0.2,
            width: 0.9,
            height: 0.8
        }));
        assert!(!valid_region(Region {
            x: 0.2,
            y: 0.2,
            width: 0.9,
            height: 0.8
        }));
        assert!(!valid_region(Region {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.8
        }));
    }
}
