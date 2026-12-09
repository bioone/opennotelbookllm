//! Verified local MP4 shots and their reviewed narration compose one film.
use super::super::{
    Cue, ENCODER_ENV, FRAME_RATE, PROBE_ENV, digest, duration_tolerance_ms, filter_value, program,
    rendering_font, srt, stderr_tail, vtt,
};
use crate::{ApiError, Result};
use notebook_audio_preprocess::normalized_frame_count;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const LIMIT_BYTES: u64 = 24 * 1024 * 1024;
const MAX_SHOT_MS: u32 = 30_000;
const MAX_FILM_MS: u32 = 120_000;
const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;
const AUDIO_RATE: u32 = 24_000;
const REGION: (u32, u32, u32, u32) = (48, 20, 1184, 486);
const SAMPLES: usize = 5;
const SAMPLE_W: usize = 64;
const SAMPLE_H: usize = 36;
const SAMPLE_PIXELS: usize = SAMPLE_W * SAMPLE_H;
const PROBE_TIME: Duration = Duration::from_secs(12);
const DECODE_TIME: Duration = Duration::from_secs(45);
const ENCODE_TIME: Duration = Duration::from_secs(180);
const STDERR_LIMIT: u64 = 64 * 1024;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ClipInspection {
    pub(super) duration_ms: u32,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) bytes: u64,
    pub(super) sha256: String,
    pub(super) sampled_frames: u32,
    pub(super) distinct_frames: u32,
}

pub(super) struct Shot<'a> {
    pub(super) video: &'a Path,
    pub(super) inspection: &'a ClipInspection,
    pub(super) audio: &'a Path,
    pub(super) duration_ms: u32,
    pub(super) title: &'a str,
    pub(super) source: &'a str,
    pub(super) quote: &'a str,
    pub(super) subtitle: &'a str,
    pub(super) provenance: &'a str,
}

pub(super) struct VerifiedOutput {
    pub(super) file: PathBuf,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) duration_ms: u32,
    pub(super) video_sha256: String,
    pub(super) bytes: u64,
}

fn output_file_error() -> ApiError {
    ApiError::internal("无法读取电影式视频工具输出")
}

fn file_len(file: &File) -> Result<u64> {
    file.metadata()
        .map(|entry| entry.len())
        .map_err(|_| output_file_error())
}

fn read_output(mut file: File, limit: u64) -> Result<Vec<u8>> {
    if file_len(&file)? > limit {
        return Err(ApiError::validation("视频工具输出超出限制"));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| output_file_error())?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| output_file_error())?;
    if bytes.len() as u64 > limit {
        return Err(ApiError::validation("视频工具输出超出限制"));
    }
    Ok(bytes)
}

fn stop(child: &mut std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn run(mut command: Command, label: &str, time: Duration, stdout_limit: u64) -> Result<Vec<u8>> {
    let stdout = tempfile::tempfile().map_err(|_| output_file_error())?;
    let stderr = tempfile::tempfile().map_err(|_| output_file_error())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout.try_clone().map_err(|_| output_file_error())?)
        .stderr(stderr.try_clone().map_err(|_| output_file_error())?)
        .spawn()
        .map_err(|_| {
            ApiError::validation(format!("无法启动 {label}，请检查 FFmpeg 和 FFprobe 配置"))
        })?;
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(_) => {
                stop(&mut child);
                return Err(ApiError::internal(format!("无法等待 {label} 完成")));
            }
        }
        if started.elapsed() >= time {
            stop(&mut child);
            return Err(ApiError::validation(format!("{label} 超时")));
        }
        let sizes = file_len(&stdout).and_then(|out| Ok((out, file_len(&stderr)?)));
        match sizes {
            Ok((out, err)) if out <= stdout_limit && err <= STDERR_LIMIT => {}
            Ok(_) => {
                stop(&mut child);
                return Err(ApiError::validation(format!("{label} 输出超出限制")));
            }
            Err(error) => {
                stop(&mut child);
                return Err(error);
            }
        }
        thread::sleep(Duration::from_millis(25));
    };
    if !status.success() {
        let detail = read_output(stderr, STDERR_LIMIT)?;
        return Err(ApiError::validation(format!(
            "{label} 失败。{}",
            stderr_tail(&detail)
        )));
    }
    if file_len(&stderr)? > STDERR_LIMIT {
        return Err(ApiError::validation(format!("{label} 输出超出限制")));
    }
    read_output(stdout, stdout_limit)
}

fn ffmpeg() -> Command {
    let mut command = Command::new(program(ENCODER_ENV, "ffmpeg"));
    command.args([
        "-nostdin",
        "-hide_banner",
        "-v",
        "error",
        "-xerror",
        "-max_alloc",
        "134217728",
    ]);
    command
}

fn ffprobe() -> Command {
    let mut command = Command::new(program(PROBE_ENV, "ffprobe"));
    command.args(["-v", "error", "-max_alloc", "134217728", "-of", "json"]);
    command
}

fn movie_input(command: &mut Command, path: &Path) {
    // Stay on the local file protocol and disable MOV external tracks and
    // aliases even when a file supplied by a provider contains them.
    command
        .args([
            "-protocol_whitelist",
            "file",
            "-f",
            "mov",
            "-enable_drefs",
            "0",
            "-use_absolute_path",
            "0",
            "-i",
        ])
        .arg(path);
}

fn local_path(path: &Path) -> Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|_| ApiError::internal("无法解析视频文件位置"))?
            .join(path)
    };
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(
            absolute.components().next(),
            Some(Component::Prefix(drive)) if matches!(drive.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        ) {
            return Err(ApiError::validation("电影镜头必须使用本机文件"));
        }
    }
    Ok(absolute)
}

fn bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let invalid = || ApiError::validation("视频素材不是可读的本机文件，或大小超出限制");
    let metadata = fs::symlink_metadata(path).map_err(|_| invalid())?;
    if !metadata.file_type().is_file() || !(1..=limit).contains(&metadata.len()) {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)
        .map_err(|_| invalid())?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() as u64 != metadata.len() {
        return Err(invalid());
    }
    Ok(bytes)
}

fn font() -> Result<String> {
    rendering_font()
        .as_deref()
        .and_then(filter_value)
        .ok_or_else(|| ApiError::validation("缺少可显示电影式视频出处的字体，请检查 ON_FONT"))
}

pub(super) fn preflight() -> Result<()> {
    font()?;
    let capabilities = |arg| {
        let mut command = ffmpeg();
        command.arg(arg);
        run(command, "FFmpeg", PROBE_TIME, 256 * 1024)
    };
    let filters = capabilities("-filters")?;
    let encoders = capabilities("-encoders")?;
    let covers = |output: &[u8], names: &[&str]| {
        let output = String::from_utf8_lossy(output);
        names
            .iter()
            .all(|name| output.split_whitespace().any(|token| token == *name))
    };
    if !covers(
        &filters,
        &[
            "scale",
            "drawtext",
            "drawbox",
            "concat",
            "fps",
            "crop",
            "pad",
            "aresample",
        ],
    ) || !covers(&encoders, &["libx264", "aac", "mov_text", "rawvideo"])
    {
        return Err(ApiError::validation(
            "当前 FFmpeg 缺少电影式视频所需的渲染能力",
        ));
    }
    let mut probe = ffprobe();
    probe.arg("-version");
    run(probe, "FFprobe", PROBE_TIME, 32 * 1024)?;
    Ok(())
}

fn report(path: &Path, args: &[&str]) -> Result<Value> {
    let mut command = ffprobe();
    command.args(args);
    movie_input(&mut command, path);
    let bytes = run(command, "FFprobe", PROBE_TIME, 160 * 1024)?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::validation("无法读取影片流信息"))
}

fn seconds(ms: u32) -> String {
    format!("{:.3}", f64::from(ms) / 1000.0)
}

fn millis(value: &Value) -> Option<u32> {
    let value = value.as_str()?.parse::<f64>().ok()?;
    (value.is_finite() && (0.0..=1000.0).contains(&value)).then(|| (value * 1000.0).round() as u32)
}

fn metadata(path: &Path) -> Result<Value> {
    report(
        path,
        &[
            "-show_entries",
            "format=format_name,duration:stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_disposition=attached_pic",
        ],
    )
}

fn sane_input(report: &Value) -> Result<(u32, u32, u32)> {
    let invalid = || ApiError::validation("电影镜头必须是 1–30 秒的真实 MP4 视频");
    let streams = report["streams"].as_array().ok_or_else(invalid)?;
    let mut pictures = streams
        .iter()
        .filter(|stream| stream["codec_type"] == "video");
    let video = pictures.next().ok_or_else(invalid)?;
    let size = |field: &str| {
        video[field]
            .as_u64()
            .filter(|dimension| (96..=1920).contains(dimension))
            .map(|dimension| dimension as u32)
            .ok_or_else(invalid)
    };
    let (width, height) = (size("width")?, size("height")?);
    let duration_ms = millis(&video["duration"])
        .filter(|ms| (1000..=MAX_SHOT_MS).contains(ms))
        .ok_or_else(invalid)?;
    let fps = video["avg_frame_rate"].as_str().and_then(|value| {
        let (n, d) = value.split_once('/')?;
        let fps = n.parse::<f64>().ok()? / d.parse::<f64>().ok()?;
        (fps.is_finite() && fps > 0.0 && fps <= 120.0).then_some(fps)
    });
    if pictures.next().is_some()
        || video["disposition"]["attached_pic"].as_i64() == Some(1)
        || width * height > 2_100_000
        || millis(&report["format"]["duration"]).is_none_or(|ms| ms > MAX_SHOT_MS)
        || !report["format"]["format_name"]
            .as_str()
            .is_some_and(|name| name.split(',').any(|format| format == "mp4"))
        || fps.is_none()
    {
        return Err(invalid());
    }
    Ok((duration_ms, width, height))
}

fn decode(path: &Path, audio: bool) -> Result<u64> {
    let mut command = ffmpeg();
    command.args(["-progress", "pipe:1", "-threads", "2"]);
    movie_input(&mut command, path);
    command.args(["-map", "0:v:0"]);
    if audio {
        command.args(["-map", "0:a:0"]);
    }
    command.args(["-f", "null", "-"]);
    let bytes = run(command, "视频完整解码", DECODE_TIME, 128 * 1024)?;
    let log = String::from_utf8_lossy(&bytes);
    log.lines()
        .rev()
        .find_map(|line| {
            line.strip_prefix("frame=")
                .and_then(|text| text.trim().parse::<u64>().ok())
        })
        .filter(|frames| *frames > 0 && log.lines().any(|line| line.trim() == "progress=end"))
        .ok_or_else(|| ApiError::validation("视频工具没有解出可播放的画面帧"))
}

fn motion_statistics(raw: &[u8]) -> Result<(u32, u32)> {
    let invalid = || ApiError::validation("镜头没有足够可核验的动态画面，请选择真实运动镜头");
    if raw.len() % SAMPLE_PIXELS != 0
        || raw.len() < 3 * SAMPLE_PIXELS
        || raw.len() > SAMPLES * SAMPLE_PIXELS
    {
        return Err(invalid());
    }
    let frames: Vec<_> = raw.chunks_exact(SAMPLE_PIXELS).collect();
    let detailed = |frame: &[u8]| {
        let (mut lo, mut hi) = (u8::MAX, 0);
        for pixel in frame {
            lo = lo.min(*pixel);
            hi = hi.max(*pixel);
        }
        hi - lo >= 20
    };
    let meaningful = frames.iter().enumerate().any(|(index, first)| {
        detailed(first)
            && frames[index + 1..].iter().any(|second| {
                detailed(second)
                    && first
                        .iter()
                        .zip(second.iter())
                        .filter(|(a, b)| a.abs_diff(**b) >= 14)
                        .count()
                        >= SAMPLE_PIXELS / 100
            })
    });
    let distinct = frames
        .iter()
        .map(|frame| digest(frame))
        .collect::<HashSet<_>>()
        .len();
    if !meaningful || distinct < 2 {
        return Err(invalid());
    }
    Ok((frames.len() as u32, distinct as u32))
}

fn sample_motion(
    path: &Path,
    offset_ms: u32,
    duration_ms: u32,
    cropped: bool,
) -> Result<(u32, u32)> {
    let guard = duration_ms / 8;
    let range = duration_ms - guard * 2;
    let (x, y, w, h) = REGION;
    let crop = if cropped {
        format!("crop={w}:{h}:{x}:{y},")
    } else {
        String::new()
    };
    let mut command = ffmpeg();
    command.args([
        "-ss",
        &seconds(offset_ms + guard),
        "-t",
        &seconds(range),
        "-threads",
        "2",
    ]);
    movie_input(&mut command, path);
    command
        .args(["-map", "0:v:0", "-an", "-sn", "-vf"])
        .arg(format!(
            "{crop}fps={}/{range},scale={SAMPLE_W}:{SAMPLE_H}:flags=area,format=gray",
            SAMPLES * 1000
        ));
    command.args([
        "-frames:v",
        "5",
        "-threads:v",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
    ]);
    let samples = run(
        command,
        "镜头抽样",
        PROBE_TIME,
        (SAMPLES * SAMPLE_PIXELS) as u64,
    )?;
    motion_statistics(&samples)
}

pub(super) fn inspect_clip(path: &Path) -> Result<ClipInspection> {
    let path = local_path(path)?;
    let original = bounded_file(&path, LIMIT_BYTES)?;
    let (duration_ms, width, height) = sane_input(&metadata(&path)?)?;
    decode(&path, false)?;
    let (sampled_frames, distinct_frames) = sample_motion(&path, 0, duration_ms, false)?;
    let sha256 = digest(&original);
    if digest(&bounded_file(&path, LIMIT_BYTES)?) != sha256 {
        return Err(ApiError::validation("镜头在解码校验期间发生变化"));
    }
    Ok(ClipInspection {
        duration_ms,
        width,
        height,
        bytes: original.len() as u64,
        sha256,
        sampled_frames,
        distinct_frames,
    })
}

fn text_width(ch: char) -> u32 {
    match ch {
        ' ' => 38,
        'M' | 'W' => 100,
        'A'..='Z' => 78,
        ch if ch.is_ascii() => 65,
        _ => 105,
    }
}

fn wrap(value: &str, width: u32) -> Vec<String> {
    let mut lines = Vec::new();
    for row in value.lines() {
        let mut rest = row.trim();
        while !rest.is_empty() {
            let mut used = 0;
            let mut last_space = None;
            let mut end = rest.len();
            for (byte, ch) in rest.char_indices() {
                used += text_width(ch);
                if used > width {
                    end = last_space.unwrap_or(byte);
                    break;
                }
                if ch.is_whitespace() {
                    last_space = Some(byte);
                }
            }
            if end == 0 {
                end = rest.chars().next().map_or(0, char::len_utf8);
            }
            lines.push(rest[..end].trim_end().to_owned());
            rest = rest[end..].trim_start();
        }
    }
    lines
}

struct TextSlot {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    font: u32,
    color: &'static str,
}

fn write_text(directory: &Path, file: &str, text: &str) -> Result<()> {
    fs::write(directory.join(file), text).map_err(|_| ApiError::internal("无法保存电影镜头文字"))
}

fn draw_text(
    directory: &Path,
    index: usize,
    label: &str,
    value: &str,
    slot: TextSlot,
    font: &str,
) -> Result<String> {
    let clean = value.replace('\t', " ");
    if clean.trim().is_empty()
        || clean
            .chars()
            .any(|ch| ch.is_control() && ch != '\r' && ch != '\n')
    {
        return Err(ApiError::validation("电影镜头的台词、来源或出处文字无效"));
    }
    for size in (16..=slot.font).rev() {
        let rows = wrap(&clean, slot.width * 100 / size);
        if rows.len() as u32 * (size + 5) <= slot.height {
            let file = format!("shot-{index}-{label}.txt");
            write_text(directory, &file, &rows.join("\n"))?;
            return Ok(format!(
                "drawtext=fontfile={font}:textfile={file}:expansion=none:fontsize={size}:fontcolor=0x{}:x={}:y={}:line_spacing=4",
                slot.color, slot.x, slot.y,
            ));
        }
    }
    Err(ApiError::validation(
        "镜头文字超出画面，请把标题、出处、引文与字幕缩短",
    ))
}

fn scene_graph(directory: &Path, index: usize, shot: &Shot<'_>, font: &str) -> Result<String> {
    let provenance = match shot.provenance {
        "local" => "本地素材",
        "generated" => "生成示意",
        _ => return Err(ApiError::validation("镜头素材来源不明")),
    };
    let (_, region_y, region_w, region_h) = REGION;
    let mut filters = vec![
        format!("fps={FRAME_RATE}"),
        format!(
            "scale={region_w}:{region_h}:force_original_aspect_ratio=decrease:force_divisible_by=2"
        ),
        "setsar=1".to_owned(),
        format!("pad={WIDTH}:{HEIGHT}:(ow-iw)/2:{region_y}+({region_h}-ih)/2:color=0x121c2b"),
        "format=yuv420p".to_owned(),
        "drawbox=x=48:y=528:w=1184:h=164:color=0x1d2b41:t=fill".to_owned(),
        "drawbox=x=48:y=528:w=5:h=164:color=0x82e3ce:t=fill".to_owned(),
    ];
    for (label, text, slot) in [
        (
            "title",
            shot.title,
            TextSlot {
                x: 70,
                y: 537,
                width: 930,
                height: 34,
                font: 24,
                color: "f8fafc",
            },
        ),
        (
            "origin",
            provenance,
            TextSlot {
                x: 1040,
                y: 539,
                width: 172,
                height: 29,
                font: 20,
                color: "82e3ce",
            },
        ),
        (
            "source",
            shot.source,
            TextSlot {
                x: 70,
                y: 570,
                width: 1130,
                height: 42,
                font: 20,
                color: "b3c9e7",
            },
        ),
        (
            "quote",
            shot.quote,
            TextSlot {
                x: 70,
                y: 608,
                width: 1130,
                height: 44,
                font: 18,
                color: "f8fafc",
            },
        ),
        (
            "subtitle",
            shot.subtitle,
            TextSlot {
                x: 70,
                y: 650,
                width: 1130,
                height: 43,
                font: 20,
                color: "f8fafc",
            },
        ),
    ] {
        filters.push(draw_text(directory, index, label, text, slot, font)?);
    }
    Ok(format!("[{index}:v]{}[v{index}]", filters.join(",")))
}

fn prepare(shots: &[Shot<'_>]) -> Result<Vec<Cue>> {
    if !(2..=6).contains(&shots.len()) {
        return Err(ApiError::validation(
            "电影式视频至少需要两个经审核的镜头，最多六个",
        ));
    }
    let mut cursor = 0_u32;
    let mut cues = Vec::with_capacity(shots.len());
    for shot in shots {
        let input = bounded_file(&local_path(shot.video)?, LIMIT_BYTES)?;
        if input.len() as u64 != shot.inspection.bytes
            || digest(&input) != shot.inspection.sha256
            || !(1000..=MAX_SHOT_MS).contains(&shot.inspection.duration_ms)
            || shot.inspection.distinct_frames < 2
        {
            return Err(ApiError::validation(
                "该镜头与已审核的真实素材不一致，请重新审核",
            ));
        }
        let audio = bounded_file(&local_path(shot.audio)?, LIMIT_BYTES)?;
        let frames = normalized_frame_count(&audio, AUDIO_RATE)
            .map_err(|_| ApiError::validation("电影式视频需要可解码的单声道 PCM 旁白"))?;
        let measured = (frames * 1000).div_ceil(u64::from(AUDIO_RATE)) as u32;
        if !(1000..=MAX_SHOT_MS).contains(&shot.duration_ms)
            || measured.abs_diff(shot.duration_ms) > 1
        {
            return Err(ApiError::validation("镜头的实测旁白时长必须在 1–30 秒内"));
        }
        let subtitle = shot.subtitle.replace("\r\n", "\n").replace('\r', "\n");
        if subtitle.trim().is_empty()
            || subtitle.contains("-->")
            || subtitle.lines().any(|line| line.trim().is_empty())
        {
            return Err(ApiError::validation(
                "电影式视频字幕不能含空白行或时间码分隔符",
            ));
        }
        let end = cursor
            .checked_add(shot.duration_ms)
            .filter(|end| *end <= MAX_FILM_MS)
            .ok_or_else(|| ApiError::validation("电影式视频实测总时长超过两分钟"))?;
        cues.push(Cue {
            start_ms: cursor,
            end_ms: end,
            text: subtitle,
        });
        cursor = end;
    }
    Ok(cues)
}

fn render(directory: &Path, shots: &[Shot<'_>], font: &str) -> Result<()> {
    let mut command = ffmpeg();
    command
        .current_dir(directory)
        .args(["-y", "-filter_complex_threads", "1"]);
    let count = shots.len();
    let mut graph = Vec::new();
    for (index, shot) in shots.iter().enumerate() {
        let loops = shot
            .duration_ms
            .div_ceil(shot.inspection.duration_ms)
            .saturating_sub(1);
        command.args([
            "-stream_loop",
            &loops.to_string(),
            "-t",
            &seconds(shot.duration_ms),
            "-threads",
            "2",
        ]);
        movie_input(&mut command, &local_path(shot.video)?);
        graph.push(scene_graph(directory, index, shot, font)?);
    }
    for (index, shot) in shots.iter().enumerate() {
        command
            .args(["-protocol_whitelist", "file", "-f", "wav", "-i"])
            .arg(local_path(shot.audio)?);
        graph.push(format!(
            "[{}:a]aresample=48000,aformat=channel_layouts=mono[a{index}]",
            count + index
        ));
    }
    command.args([
        "-protocol_whitelist",
        "file",
        "-f",
        "srt",
        "-i",
        "final.srt",
    ]);
    let pictures = (0..count)
        .map(|index| format!("[v{index}]"))
        .collect::<String>();
    let voices = (0..count)
        .map(|index| format!("[a{index}]"))
        .collect::<String>();
    graph.push(format!("{pictures}concat=n={count}:v=1:a=0[v]"));
    graph.push(format!("{voices}concat=n={count}:v=0:a=1[a]"));
    command.arg("-filter_complex").arg(graph.join(";"));
    command
        .args(["-map", "[v]", "-map", "[a]", "-map"])
        .arg(format!("{}:s:0", count * 2));
    command
        .args([
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-preset",
            "veryfast",
            "-crf",
            "20",
            "-maxrate",
            "1400k",
            "-bufsize",
            "2800k",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-c:s",
            "mov_text",
            "-movflags",
            "+faststart",
            "-fs",
        ])
        .arg(LIMIT_BYTES.to_string())
        .arg("final.mp4");
    run(command, "电影式视频编码", ENCODE_TIME, 16 * 1024)?;
    Ok(())
}

fn verify_tracks(path: &Path, expected: u32, cues: &[Cue]) -> Result<u32> {
    let invalid = || ApiError::validation("影片的画幅、声画或字幕轨与已审核分镜不一致");
    let final_report = metadata(path)?;
    let tolerance = duration_tolerance_ms(cues.len());
    let length = millis(&final_report["format"]["duration"])
        .filter(|ms| ms.abs_diff(expected) <= tolerance)
        .ok_or_else(invalid)?;
    let streams = final_report["streams"].as_array().ok_or_else(invalid)?;
    if streams.len() != 3 {
        return Err(invalid());
    }
    for (kind, codec) in [
        ("video", "h264"),
        ("audio", "aac"),
        ("subtitle", "mov_text"),
    ] {
        let stream = streams
            .iter()
            .find(|stream| stream["codec_type"] == kind && stream["codec_name"] == codec)
            .ok_or_else(invalid)?;
        if !millis(&stream["duration"]).is_some_and(|ms| ms.abs_diff(expected) <= tolerance)
            || (kind == "video"
                && (stream["width"].as_u64(), stream["height"].as_u64())
                    != (Some(u64::from(WIDTH)), Some(u64::from(HEIGHT))))
        {
            return Err(invalid());
        }
    }
    let subtitle_report = report(
        path,
        &[
            "-select_streams",
            "s:0",
            "-show_packets",
            "-show_entries",
            "packet=pts_time,duration_time,size",
        ],
    )?;
    let packets = subtitle_report["packets"].as_array().ok_or_else(invalid)?;
    let captions: Vec<_> = packets
        .iter()
        .filter(|packet| {
            packet["size"]
                .as_str()
                .and_then(|size| size.parse::<u64>().ok())
                .or_else(|| packet["size"].as_u64())
                .is_some_and(|size| size > 2)
        })
        .collect();
    if captions.len() != cues.len()
        || !captions.into_iter().zip(cues).all(|(packet, cue)| {
            millis(&packet["pts_time"]).is_some_and(|ms| ms.abs_diff(cue.start_ms) <= 2)
                && millis(&packet["duration_time"])
                    .is_some_and(|ms| ms.abs_diff(cue.end_ms - cue.start_ms) <= 2)
        })
    {
        return Err(ApiError::validation("影片字幕轨与镜头时间码不一致"));
    }
    Ok(length)
}

pub(super) fn encode(directory: &Path, shots: &[Shot<'_>]) -> Result<VerifiedOutput> {
    let directory = local_path(directory)?;
    let font = font()?;
    let cues = prepare(shots)?;
    let expected = cues.last().map(|cue| cue.end_ms).unwrap_or(0);
    write_text(&directory, "final.srt", &srt(&cues))?;
    write_text(&directory, "final.vtt", &vtt(&cues))?;
    render(&directory, shots, &font)?;
    let file = directory.join("final.mp4");
    let bytes = bounded_file(&file, LIMIT_BYTES)?;
    let duration_ms = verify_tracks(&file, expected, &cues)?;
    decode(&file, true)?;
    for cue in &cues {
        // Test actual movie pixels above the title, quote and captions; the
        // provenance overlay cannot supply motion to a failed picture.
        sample_motion(&file, cue.start_ms, cue.end_ms - cue.start_ms, true)?;
    }
    Ok(VerifiedOutput {
        file,
        width: WIDTH,
        height: HEIGHT,
        duration_ms,
        video_sha256: digest(&bytes),
        bytes: bytes.len() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solid_color_changes_and_repeated_stills_have_no_motion_evidence() {
        let fades: Vec<_> = [20_u8, 90, 160]
            .into_iter()
            .flat_map(|gray| std::iter::repeat_n(gray, SAMPLE_PIXELS))
            .collect();
        assert!(motion_statistics(&fades).is_err());
        let still: Vec<_> = (0..SAMPLE_PIXELS)
            .map(|index| if index % 3 == 0 { 210_u8 } else { 40 })
            .collect();
        assert!(motion_statistics(&still.repeat(3)).is_err());
        let mut animated = still.repeat(3);
        animated[SAMPLE_PIXELS..SAMPLE_PIXELS + 80].fill(120);
        assert_eq!(motion_statistics(&animated).unwrap(), (3, 2));
    }
}
