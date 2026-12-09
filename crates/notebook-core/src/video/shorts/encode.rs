//! Renders reviewed short-video cards into a verified movie in the caller's staging directory.
use super::super::{
    Cue, ENCODER_ENV, FRAME_RATE, PROBE_ENV, Verified, digest, duration_tolerance_ms, filter_value,
    program, rendering_font, srt, stderr_tail, verify_final, vtt,
};
use crate::{ApiError, Result};
use notebook_audio_preprocess::normalized_frame_count;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const SAMPLE_RATE: u32 = 24_000;
const MAX_MEDIA_BYTES: u64 = 24 * 1024 * 1024;
const MAX_SCENES: usize = 6;
const ACCENTS: [&str; 6] = ["6ee7d4", "93c5fd", "fcd88f", "c4b5fd", "a7f3d0", "f9a8d4"];

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Orientation {
    #[default]
    Portrait,
    Landscape,
}

impl Orientation {
    pub(super) fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Portrait => (720, 1280),
            Self::Landscape => (1280, 720),
        }
    }
}

pub(super) struct Clip<'a> {
    pub(super) title: &'a str,
    pub(super) fact: &'a str,
    pub(super) source: &'a str,
    pub(super) subtitle: &'a str,
    pub(super) audio: &'a Path,
    pub(super) duration_ms: u32,
}

pub(super) struct VerifiedOutput {
    pub(super) file: PathBuf,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) duration_ms: u32,
    pub(super) video_sha256: String,
    pub(super) bytes: u64,
    pub(super) frames: u64,
}

struct Tools {
    encoder: OsString,
    probe: OsString,
    font: String,
}

fn installed_tools() -> Result<Tools> {
    let font = rendering_font()
        .as_deref()
        .and_then(filter_value)
        .ok_or_else(|| ApiError::validation("缺少可用于显示短片原文的字体，请检查 ON_FONT 配置"))?;
    Ok(Tools {
        encoder: program(ENCODER_ENV, "ffmpeg"),
        probe: program(PROBE_ENV, "ffprobe"),
        font,
    })
}

pub(super) fn preflight() -> Result<()> {
    let tools = installed_tools()?;
    let ffmpeg = |operation| {
        let output = Command::new(&tools.encoder)
            .args(["-hide_banner", operation])
            .output()
            .map_err(|_| ApiError::validation("无法运行 FFmpeg，请检查 ON_FFMPEG 或 PATH"))?;
        if !output.status.success() {
            return Err(ApiError::validation("FFmpeg 无法列出所需的短片编解码能力"));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    };
    let filters = ffmpeg("-filters")?;
    let encoders = ffmpeg("-encoders")?;
    if ![
        "color",
        "drawbox",
        "drawtext",
        "fade",
        "concat",
        "aresample",
    ]
    .iter()
    .all(|name| filters.split_whitespace().any(|found| found == *name))
        || !["libx264", "aac", "mov_text"]
            .iter()
            .all(|name| encoders.split_whitespace().any(|found| found == *name))
    {
        return Err(ApiError::validation(
            "当前 FFmpeg 缺少短片所需的画面、语音或字幕支持",
        ));
    }
    if !Command::new(&tools.probe)
        .arg("-version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        return Err(ApiError::validation(
            "无法运行 FFprobe，请检查 ON_FFPROBE 或 PATH",
        ));
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Area {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    font: u32,
}

struct Layout {
    title: Area,
    fact: Area,
    source: Area,
    caption: Area,
    fact_panel: (u32, u32, u32, u32),
    caption_panel: (u32, u32, u32, u32),
    progress: (u32, u32, u32),
}

impl Layout {
    fn for_orientation(orientation: Orientation) -> Self {
        match orientation {
            Orientation::Portrait => Self {
                title: Area {
                    x: 72,
                    y: 142,
                    width: 576,
                    height: 196,
                    font: 58,
                },
                fact: Area {
                    x: 88,
                    y: 469,
                    width: 544,
                    height: 188,
                    font: 51,
                },
                source: Area {
                    x: 68,
                    y: 776,
                    width: 584,
                    height: 140,
                    font: 26,
                },
                caption: Area {
                    x: 80,
                    y: 1035,
                    width: 560,
                    height: 138,
                    font: 28,
                },
                fact_panel: (56, 396, 608, 327),
                caption_panel: (56, 1005, 608, 178),
                progress: (56, 1213, 608),
            },
            Orientation::Landscape => Self {
                title: Area {
                    x: 106,
                    y: 71,
                    width: 1068,
                    height: 128,
                    font: 54,
                },
                fact: Area {
                    x: 126,
                    y: 276,
                    width: 1028,
                    height: 148,
                    font: 56,
                },
                source: Area {
                    x: 102,
                    y: 471,
                    width: 1076,
                    height: 64,
                    font: 25,
                },
                caption: Area {
                    x: 116,
                    y: 565,
                    width: 1048,
                    height: 82,
                    font: 25,
                },
                fact_panel: (90, 227, 1100, 218),
                caption_panel: (90, 544, 1100, 109),
                progress: (90, 673, 1100),
            },
        }
    }
}

fn advance(ch: char) -> u32 {
    match ch {
        ' ' => 38,
        'M' | 'W' => 100,
        'A'..='Z' => 77,
        ch if ch.is_ascii() => 64,
        _ => 106,
    }
}

fn wrap(text: &str, limit: u32) -> Vec<String> {
    let mut lines = Vec::new();
    for paragraph in text.lines() {
        let mut remaining = paragraph.trim();
        while !remaining.is_empty() {
            let mut width = 0;
            let mut recent_space = None;
            let mut end = remaining.len();
            for (byte, ch) in remaining.char_indices() {
                width += advance(ch);
                if width > limit {
                    end = recent_space.unwrap_or(byte);
                    break;
                }
                if ch.is_whitespace() {
                    recent_space = Some(byte);
                }
            }
            if end == 0 {
                end = remaining.chars().next().map(char::len_utf8).unwrap_or(0);
            }
            lines.push(remaining[..end].trim_end().to_owned());
            remaining = remaining[end..].trim_start();
        }
    }
    lines
}

fn fitting_text(value: &str, area: Area) -> Result<(String, u32)> {
    let clean = value.replace('\t', " ");
    if clean.trim().is_empty()
        || clean
            .chars()
            .any(|ch| ch.is_control() && ch != '\n' && ch != '\r')
    {
        return Err(ApiError::validation("短片文字为空或含无法显示的控制字符"));
    }
    for font in (16..=area.font).rev().step_by(2) {
        let lines = wrap(&clean, area.width * 100 / font);
        if lines.len() as u32 * (font + 8) <= area.height {
            return Ok((lines.join("\n"), font));
        }
    }
    Err(ApiError::validation(
        "短片场景中的文字超出画面，请缩短该场文字",
    ))
}

fn write(directory: &Path, name: &str, contents: &str) -> Result<()> {
    fs::write(directory.join(name), contents)
        .map_err(|_| ApiError::internal("无法保存短片暂存文本"))
}

fn panel((x, y, w, h): (u32, u32, u32, u32), color: &str) -> String {
    format!("drawbox=x={x}:y={y}:w={w}:h={h}:color=0x{color}:t=fill")
}

fn scene_filter(
    directory: &Path,
    layout: &Layout,
    index: usize,
    clip: &Clip<'_>,
    font: &str,
    scene_count: usize,
) -> Result<String> {
    let accent = ACCENTS[index % ACCENTS.len()];
    let (x, y, width) = layout.progress;
    let (card_x, card_y, _, card_height) = layout.fact_panel;
    let mut filters = vec![
        panel(layout.fact_panel, "203047"),
        panel((card_x, card_y, 6, card_height), accent),
        panel(layout.caption_panel, "1a2437"),
        panel((x, y, width, 6), "344761"),
        panel(
            (x, y, width * (index as u32 + 1) / scene_count as u32, 6),
            accent,
        ),
    ];
    for (slot, content, area, color) in [
        ("title", clip.title, layout.title, "f8fafc"),
        ("fact", clip.fact, layout.fact, accent),
        ("source", clip.source, layout.source, "c3d1e5"),
        ("subtitle", clip.subtitle, layout.caption, "f8fafc"),
    ] {
        let name = format!("short-{index}-{slot}.txt");
        let (text, size) = fitting_text(content, area)?;
        write(directory, &name, &text)?;
        filters.push(format!(
            "drawtext=fontfile={font}:textfile={name}:expansion=none:fontsize={size}:fontcolor=0x{color}:x={}:y={}:line_spacing=7",
            area.x, area.y,
        ));
    }
    filters.push("format=yuv420p".to_owned());
    filters.push("fade=t=in:st=0:d=0.30:color=0x111827".to_owned());
    Ok(format!("[{index}:v]{}[v{index}]", filters.join(",")))
}

fn prepare_cues(clips: &[Clip<'_>]) -> Result<Vec<Cue>> {
    if !(1..=MAX_SCENES).contains(&clips.len()) {
        return Err(ApiError::validation("短片场景数超出限制"));
    }
    let mut start = 0_u32;
    let mut cues = Vec::with_capacity(clips.len());
    for clip in clips {
        let bytes = fs::metadata(clip.audio)
            .ok()
            .filter(|info| info.is_file() && info.len() <= MAX_MEDIA_BYTES)
            .and_then(|_| fs::read(clip.audio).ok())
            .ok_or_else(|| ApiError::validation("短片场景缺少可用的旁白音频"))?;
        let frames = normalized_frame_count(&bytes, SAMPLE_RATE)
            .map_err(|_| ApiError::validation("短片旁白音频无法按 PCM WAV 解码"))?;
        let measured = (frames * 1000).div_ceil(u64::from(SAMPLE_RATE)) as u32;
        if clip.duration_ms == 0 || measured.abs_diff(clip.duration_ms) > 1 {
            return Err(ApiError::validation("短片场景的旁白实时时长与分镜不一致"));
        }
        let subtitle = clip.subtitle.replace("\r\n", "\n").replace('\r', "\n");
        if subtitle.trim().is_empty()
            || subtitle.contains("-->")
            || subtitle.lines().any(|line| line.trim().is_empty())
        {
            return Err(ApiError::validation("短片字幕含空白行或时间码分隔符"));
        }
        let end = start
            .checked_add(clip.duration_ms)
            .ok_or_else(|| ApiError::validation("短片时长超出范围"))?;
        cues.push(Cue {
            start_ms: start,
            end_ms: end,
            text: subtitle,
        });
        start = end;
    }
    Ok(cues)
}

fn run_encoder(
    tools: &Tools,
    directory: &Path,
    orientation: Orientation,
    clips: &[Clip<'_>],
) -> Result<Output> {
    let mut command = Command::new(&tools.encoder);
    command
        .current_dir(directory)
        .args(["-nostdin", "-hide_banner", "-v", "error", "-y"]);
    let (width, height) = orientation.dimensions();
    let layout = Layout::for_orientation(orientation);
    let mut filters = Vec::new();
    for (index, clip) in clips.iter().enumerate() {
        let duration = format!("{:.3}", f64::from(clip.duration_ms) / 1000.0);
        command
            .args(["-f", "lavfi", "-t", &duration, "-i"])
            .arg(format!(
                "color=c=0x111827:s={width}x{height}:r={FRAME_RATE}"
            ));
        filters.push(scene_filter(
            directory,
            &layout,
            index,
            clip,
            &tools.font,
            clips.len(),
        )?);
    }
    let count = clips.len();
    for (index, clip) in clips.iter().enumerate() {
        let input = if clip.audio.is_absolute() {
            clip.audio.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|_| ApiError::internal("无法解析短片旁白路径"))?
                .join(clip.audio)
        };
        command.arg("-i").arg(input);
        filters.push(format!(
            "[{}:a]aresample=48000,aformat=channel_layouts=mono[a{index}]",
            count + index
        ));
    }
    command.args(["-i", "final.srt"]);
    let pictures = (0..count)
        .map(|index| format!("[v{index}]"))
        .collect::<String>();
    let voices = (0..count)
        .map(|index| format!("[a{index}]"))
        .collect::<String>();
    filters.push(format!("{pictures}concat=n={count}:v=1:a=0[v]"));
    filters.push(format!("{voices}concat=n={count}:v=0:a=1[a]"));
    command.arg("-filter_complex_threads").arg("1");
    command.arg("-filter_complex").arg(filters.join(";"));
    command
        .args(["-map", "[v]", "-map", "[a]", "-map"])
        .arg(format!("{}:s:0", count * 2));
    command.args([
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-maxrate",
        "1800k",
        "-bufsize",
        "3600k",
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
        "final.mp4",
    ]);
    command
        .output()
        .map_err(|_| ApiError::validation("无法运行 FFmpeg，请检查 ON_FFMPEG 或 PATH"))
}

fn probe_json(probe: &OsStr, file: &Path, args: &[&str]) -> Result<Value> {
    let output = Command::new(probe)
        .args(["-v", "error", "-of", "json"])
        .args(args)
        .arg(file)
        .output()
        .map_err(|_| ApiError::validation("无法运行 FFprobe，请检查 ON_FFPROBE 或 PATH"))?;
    if !output.status.success() {
        return Err(ApiError::validation("FFprobe 无法检查刚生成的短片"));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| ApiError::validation("FFprobe 返回的短片检查结果无效"))
}

fn millis(value: &Value) -> Option<u32> {
    let seconds = value.as_str()?.parse::<f64>().ok()?;
    (seconds.is_finite() && seconds >= 0.0 && seconds <= f64::from(u32::MAX) / 1000.0)
        .then(|| (seconds * 1000.0).round() as u32)
}

fn verify_tracks(
    probe: &OsStr,
    file: &Path,
    dimensions: (u32, u32),
    cues: &[Cue],
    duration: u32,
    tolerance: u32,
) -> Result<()> {
    let report = probe_json(
        probe,
        file,
        &[
            "-show_entries",
            "stream=codec_type,codec_name,width,height,duration",
        ],
    )?;
    let invalid = || ApiError::validation("短片没有同时满足画幅、声音和字幕轨的检查");
    let streams = report["streams"].as_array().ok_or_else(invalid)?;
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
        if !millis(&stream["duration"]).is_some_and(|ms| ms.abs_diff(duration) <= tolerance)
            || (kind == "video"
                && (stream["width"].as_u64(), stream["height"].as_u64())
                    != (Some(u64::from(dimensions.0)), Some(u64::from(dimensions.1))))
        {
            return Err(invalid());
        }
    }
    let report = probe_json(
        probe,
        file,
        &[
            "-select_streams",
            "s:0",
            "-show_packets",
            "-show_entries",
            "packet=pts_time,duration_time,size",
        ],
    )?;
    let packets = report["packets"].as_array().ok_or_else(invalid)?;
    // mov_text may put an empty two-byte clearing packet between captions.
    let packets: Vec<_> = packets
        .iter()
        .filter(|packet| {
            packet["size"]
                .as_str()
                .and_then(|size| size.parse::<usize>().ok())
                .is_some_and(|bytes| bytes > 2)
        })
        .collect();
    if packets.len() != cues.len()
        || !packets.into_iter().zip(cues).all(|(packet, cue)| {
            millis(&packet["pts_time"]).is_some_and(|start| start.abs_diff(cue.start_ms) <= 2)
                && millis(&packet["duration_time"])
                    .is_some_and(|ms| ms.abs_diff(cue.end_ms - cue.start_ms) <= 2)
        })
    {
        return Err(ApiError::validation("短片字幕轨的时间与旁白场景不一致"));
    }
    Ok(())
}

pub(super) fn encode(
    directory: &Path,
    orientation: Orientation,
    clips: &[Clip<'_>],
) -> Result<VerifiedOutput> {
    let tools = installed_tools()?;
    let cues = prepare_cues(clips)?;
    let expected = cues.last().map(|cue| cue.end_ms).unwrap_or(0);
    write(directory, "final.srt", &srt(&cues))?;
    write(directory, "final.vtt", &vtt(&cues))?;
    let output = run_encoder(&tools, directory, orientation, clips)?;
    if !output.status.success() {
        return Err(ApiError::validation(format!(
            "无法编码短片。{}",
            stderr_tail(&output.stderr)
        )));
    }
    let file = directory.join("final.mp4");
    let bytes = fs::metadata(&file)
        .ok()
        .filter(|info| info.is_file() && (1..=MAX_MEDIA_BYTES).contains(&info.len()))
        .and_then(|_| fs::read(&file).ok())
        .ok_or_else(|| ApiError::validation("短片输出文件缺失或超过 24 MiB"))?;
    let tolerance = duration_tolerance_ms(cues.len());
    let verified = match verify_final(&tools.probe, &tools.encoder, &file, expected, tolerance) {
        Verified::Confirmed(result) => result,
        Verified::Unavailable => return Err(ApiError::validation("FFprobe 不可用，短片未验证")),
        Verified::Refused(reason) => return Err(ApiError::validation(reason)),
    };
    let (width, height) = orientation.dimensions();
    verify_tracks(
        &tools.probe,
        &file,
        (width, height),
        &cues,
        expected,
        tolerance,
    )?;
    Ok(VerifiedOutput {
        file,
        width,
        height,
        duration_ms: verified.probe.duration_ms,
        video_sha256: digest(&bytes),
        bytes: bytes.len() as u64,
        frames: verified.decoded_frames,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_filter_uses_only_fixed_textfile_names_for_reviewed_text() {
        let dir = tempfile::tempdir().unwrap();
        let literal = "42 µM; [group]: %{pts}";
        let clip = Clip {
            title: "测量记录",
            fact: literal,
            source: "论文：实验一",
            subtitle: "条件与结果",
            audio: Path::new("unused.wav"),
            duration_ms: 2000,
        };
        let filter = scene_filter(
            dir.path(),
            &Layout::for_orientation(Orientation::Portrait),
            0,
            &clip,
            "font",
            1,
        )
        .unwrap();
        assert!(filter.contains("textfile=short-0-fact.txt:expansion=none"));
        assert!(filter.contains("fade=t=in"));
        assert!(!filter.contains(literal));
        let rendered = fs::read_to_string(dir.path().join("short-0-fact.txt")).unwrap();
        assert_eq!(
            rendered.split_whitespace().collect::<Vec<_>>(),
            literal.split_whitespace().collect::<Vec<_>>()
        );
    }

    #[test]
    fn picture_sizes_and_rejected_text_are_explicit() {
        assert_eq!(Orientation::Portrait.dimensions(), (720, 1280));
        assert_eq!(Orientation::Landscape.dimensions(), (1280, 720));
        let area = Layout::for_orientation(Orientation::Portrait).fact;
        assert!(fitting_text("数字\0单位", area).is_err());
        assert!(fitting_text(&"无法放入".repeat(100), area).is_err());
    }
}
