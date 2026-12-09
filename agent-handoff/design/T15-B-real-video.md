# T15-B · 真实编码链路可行性定界

- 仓库：`E:\electron\notebook\open-notebook-rust`
- 本次探测时的 HEAD：`415fce0`（2026-12-08，`docs(handoff): record T23-A and the audit's verdict`），工作树干净。**任务书写的 `c33d4c1` 已不是当前 HEAD**，期间有其他 agent 提交；本文件读取的 `crates/notebook-core/src/video.rs` 与 HEAD 逐字节一致（`git diff --stat HEAD -- crates/notebook-core/src/video.rs` 为空，369 行）。
- 性质：**可行性定界，不是实现票**。本文件未修改任何既有文件，未执行 `git add/commit/push`，未改 `Cargo.toml` / `package.json`。
- 探测环境：Windows x64，`node v26.13.1`，`Python 3.14.10`，Rust 工作区按仓库锁版。

## 0. 证据分级（全文适用）

| 标记 | 含义 |
|---|---|
| **【实测】** | 我在本机跑出来的命令与原始输出，命令可复现，见第 8 节 |
| **【公开】** | 我实际抓取的公开资料，附 URL；未抓到的写"未确证" |
| **【推断】** | 我的工程判断，可能与实际不符，不构成事实 |

**本文件没有做的**：没有编译 Rust、没有跑全量门禁、没有启动任何长时构建、没有在三端分发物上验证任何结论、没有取得任何法务意见。所有"跨平台"结论都是**未实测**的。

---

## 决定（2026-12-08，主事人）

**T15 就按"本机已安装的 ffmpeg + 缺失即显式降级"发布：不捆绑编码器、不新增编解码依赖。**

- §5 的三条候选路线里选定"调用机器上已有的 ffmpeg"这条；纯 Rust 编码器与"继续不做真实编码"都不采纳。
- 不随包分发 ffmpeg（许可证与体积的理由见 §1.3：本机 GPL 构建单文件约 220 MiB，是安装包体积翻倍的代价）。缺失时的行为必须是**显式降级**：请求成功、分镜与字幕完整、`encoder_missing` 明确、不发布半成品、不声称可播放。
- 这条决定同时是**验收边界**：`scripts/verify-bundled-licenses.mjs` 现在会遍历解包目录，只要出现 `ffmpeg`/`ffprobe`/`avcodec`/`avformat`/`avutil`/`swscale`/`swresample` 之类的文件就判失败（反向验证：往夹具里放一个假的 `ffmpeg.exe` 必须变红）；CI 也会安装 ffmpeg 并设 `ON_REQUIRE_ENCODER=1`，使缺编码器时视频套件直接失败而不是静默 skip。
- 据此，§1.5 里"先批 2–3 人日把 T15 降级为分镜预览"的建议**不再适用**：真实编码已经是交付形态，剩余工作是把画面质量与局部重编做到位（见 T15-C 的 S2）。

---

## 1. 结论摘要

1. 审计原文对 `video.rs` 的描述**完全属实**，并且我把它推到了审计没做的最后一步：**把 `package_mp4` 的字节逐字节复刻出来交给真实 `ffprobe`/`ffmpeg`**。结果是：容器被识别为 `mov,mp4,m4a,3gp,3g2,mj2`（`probe_score 100`），但**只有 1 条 `codec_type=data` 的流，零视频流、零音频流**；`ffmpeg -i` 报 `Stream #0:0[0xffffffff]: Data: none`、`Duration: N/A`，解码时报 `Output file does not contain any stream`。**`decodable:true` 在"能被播放器播放"这个意义上不成立。**
2. 本机**有**完整可用的 FFmpeg（`9.1-full_build`），我用它跑通了"3 张幻灯片静帧 + 3 段真实时长不同的旁白 + 字幕轨"的等价最短链路：**0.48 秒**编码出 **7.267 秒**、`h264`+`aac`+`mov_text`、138,725 字节的成片。**"最小可播放产物"本身没有技术悬念，难点全在"能不能随包分发这个编码器"。**
3. 本机 ffmpeg 是 `--enable-gpl --enable-version3` 的**静态 GPL 构建**，单个 `ffmpeg.exe` **231,078,400 字节（≈220 MiB）**，`ffprobe.exe` 同量级。**这不是一个"加个依赖"的代价，是把安装包翻一倍。** Electron 自带的 `ffmpeg.dll` 只有 3,097,600 字节，是 Chromium 内部的解码 DLL，不是可用编码器。
4. Rust 侧今天**完全没有**两条最基础的链路：没有任何 crate 调用外部进程（`Command::new` 全仓 0 命中），也没有任何光栅化/图片/字体依赖（`image`/`png`/`font` 全仓 0 命中）。幻灯片唯一的出口是 `write_pptx` 的 XML。**"幻灯片对象 → 像素"这一步今天不存在。**
5. 因此 T15 的"真实编码"不是一个 10–20 人日内可闭环的工程量问题，它**前置一个发行/许可决定**：捆绑 GPL FFmpeg（体积翻倍 + GPL + H.264 专利）／纯 Rust 编码器（H.264 用 OpenH264 自编译=无 Cisco 专利覆盖；AV1 用 rav1e 绕开 H.264 专利池但编码更慢）／继续不做真实编码。**在做出该决定之前，T15 里任何"真实 MP4"验收都无法通过**，估算也无法成立。

**建议主事人的决定（一句话）**：**先批 2–4 人日把 T15 诚实降级为"分镜预览 + 真实时长旁白 + 外挂字幕"（不引入任何新依赖），把"真实编码"另立一张以"编码器与许可决定"为前置的票（单模板 6–10 人日），不要让它继续挂在 T15 的 10–20 人日里。**

---

## 2. 现状核实：审计原文逐条复核

审计原文（任务书引用）：

> `video.rs:207-220` 的 `moov` 只有一个 `mvhd` 加一个假 `trak/mdia`，`mdat` 是文本样本（`:82-91`），字幕在自定义顶层 `vttc` 盒；`package` 的 `decodable:true` 来自自家 `decode_package`（`:343-354`），测试也是 Node 自写盒解析。真实成立的只有分场与"替换一场只重建一场"。

**逐条复核结果（【实测】读码 + 跑码）**：

| 审计断言 | 复核 | 依据 |
|---|---|---|
| `moov` 只有 `mvhd` + 假 `trak/mdia` | **属实** | `video.rs:207-220`：`moov()` 只写 `mvhd`（100 字节全零加几个字段）与 `boxed(b"trak", boxed(b"mdia", u32::to_be_bytes(media_len)))`。`trak` 内没有 `tkhd`、`mdia` 内没有 `mdhd`/`hdlr`/`minf`/`stbl`，`mdia` 的"payload"只是 4 字节的 media 长度。不是合法的媒体轨道。 |
| `mdat` 是文本样本 | **属实** | `video.rs:82-91`：`segment_bytes`/`final_bytes` 把 `slide_text\nnarration\nsubtitle` 的 UTF-8 字节直接当"样本"，每个样本前加 4 字节长度。没有任何编码。 |
| 字幕在自定义顶层 `vttc` 盒 | **属实** | `video.rs:195`：`file.extend(boxed(b"vttc", vtt.as_bytes()))`。`vttc` 不是 ISO BMFF 的标准盒类型（标准里 `vttc` 是 WebVTT 样本盒，只能出现在 `wvtt` 样本条目内部，不能作顶层盒）。 |
| `decodable:true` 来自自家 `decode_package` | **属实** | `video.rs:343-354`：`video_package` 读 `final.mp4` → 调 `decode_package(&bytes)?` → 返回 `"decodable": true`。`decode_package`（`:127-182`）用自家 `box_payload` 走盒，只检查 `mvhd` 的 timescale==1000、`duration == 样本数*2000`、`mdat` 里样本长度自洽、每段字幕包含样本最后一行。**全程没有第三方解码器参与。** |
| 测试也是 Node 自写盒解析 | **属实** | `tests/video.test.mjs`：文件自带 `boxes(buf)` / `decode(buf)`，用 `buf.readUInt32BE` 手工遍历盒，断言 `mvhd.payload.readUInt32BE(12) === 1000`、`duration === samples.length * 2000`、`cues[index].includes(sample.split('\n').at(-1))`。它证明的是"字节布局和我自己写的一致"，不是"能被解码"。 |
| 真实成立的只有分场与单场重建 | **属实** | `publish()`（`:260-290`）按 `segment_sha256` 比对跳过未变场次，`rebuilt` 数组由真实比对产生；`replace_scene`（`:307-337`）重建场景列表并重新 `publish`。**这套"依赖哈希 + 只重建脏场次"的骨架是真的**，也是唯一值得保留的部分。 |
| 两种模板、参数动画、真解码/音画同步、导出后可恢复都没有 | **属实** | 全仓 grep：`video.rs` 里没有模板概念（每页一段旁白+字幕，固定 2000 ms/场）；没有参数动画；没有音频轨（`moov` 里根本没有音频 `trak`）；`vttc` 不在标准位置，播放器不会读出字幕。 |

### 2.1 我补做的关键一步：把字节交给真实 `ffprobe`

审计停在了读码。我把 `package_mp4` 的字节布局**逐字段复刻**成 Node 脚本（只复刻布局，不改语义：`ftyp`/`moov{mvhd,trak{mdia(len)}}`/`mdat`/`vttc`，1 个 219 字节的 UTF-8 样本，`duration=2000`），生成 247 字节文件后交给 ffprobe/ffmpeg。**【实测】**：

```
top-level boxes: ftyp:28 moov:136 mdat:52 vttc:31     (共 247 字节)

$ ffprobe -v error -show_entries stream=index,codec_type,codec_name -of csv=p=0 video_rs_replica.mp4
0,unknown,data

$ ffprobe -v error -show_entries format=duration,nb_streams -of default=nw=1 video_rs_replica.mp4
nb_streams=1
duration=N/A

$ ffmpeg -hide_banner -i video_rs_replica.mp4 -f null -
[in#0 @ ...] stream 0, timescale not set
  Duration: N/A, bitrate: N/A
  Stream #0:0[0xffffffff]: Data: none
[out#0/null @ ...] Output file does not contain any stream
Error opening output file -.
Error opening output files: Invalid argument
```

读法（**这是本文件最重要的一段**）：

- `probe_score 100` + `format_name=mov,mp4,m4a,3gp,3g2,mj2` 说明**外壳像 MP4**——这大概就是"看起来能打开"的错觉来源。
- `nb_streams=1`，唯一一条是 `codec_type=data`、`codec_name` 为空、`codec_tag_string=[0][0][0][0]`。**它被解析成了一条"未知数据轨"，不是视频轨。**
- `stream 0, timescale not set` 直接说明那条假 `trak` 没有可用的时间基准；`mvhd` 里写的 2000 ms 被完全忽略（`duration=N/A`）。
- `Output file does not contain any stream` 是解码失败的确证：**没有任何播放器或转码器能从这份文件里取出一帧画面或一段声音。**

补充边界（**诚实**）：`ffprobe` 单独跑时**退出码是 0**，因为它成功解析了容器。所以"用 ffprobe 返回码当门禁"是**不成立**的——门禁必须断言"存在 `codec_type=video` 的流且能解出至少一帧"，而不是"命令没报错"。这一点必须写进 T15 的 `test_plan`，否则很容易再造一个自欺的绿灯。

---

## 3. 问题 1：本机现在有没有可用的编码器？

### 3.1 FFmpeg / FFprobe：有，且在 PATH 上（**这是开发机，不是分发答案**）

**【实测】** `where.exe`：

```
C:\Users\Megarobo\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffmpeg.exe
C:\Users\Megarobo\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffprobe.exe
C:\Program Files\nodejs\node.exe
C:\Users\Megarobo\AppData\Local\Programs\Python\Python314\python.exe
```

**【实测】** `ffmpeg -version` 首行与关键 configure 项：

```
ffmpeg version 9.1-full_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers
built with gcc 16.2.0 (Rev6, Built by MSYS2 project)
configuration: --enable-gpl --enable-version3 --enable-static ... --enable-libx264 --enable-libx265
  --enable-libvpx --enable-libsvtav1 --enable-librav1e --enable-libaom --enable-libmp3lame --enable-libopus
  --enable-libass --enable-freetype --enable-fontconfig --enable-libharfbuzz --enable-mediafoundation
  --enable-whisper ...
libavutil 61.19.100 / libavcodec 63.24.100 / libavformat 63.16.100
```

**【实测】** 可用编码器（节选，`ffmpeg -encoders`）：

```
V....D libaom-av1 / librav1e / libsvtav1 (AV1)
V....D libx264 / libx264rgb (H.264)
V....D libx265 (HEVC)
V....D libvpx-vp9 (VP9)
A....D aac / aac_mf / libmp3lame / libopus / libvorbis
```

**【实测】** 单文件体积（`--enable-static`，所以是单体 exe）：

```
ffplay.exe   232,610,304
ffmpeg.exe   231,078,400
ffprobe.exe  230,862,848
```

**这台机器上什么都能编。但这条路径与"随安装包分发"是两件事**：`--enable-gpl --enable-version3` 意味着这是 **GPLv3 构建**；220 MiB/个的体积意味着捆绑 `ffmpeg.exe`+`ffprobe.exe` 要给安装包加约 440 MiB。这两点在第 5、6 节展开。

### 3.2 Electron 自带的 `ffmpeg.dll`：不是"完整 ffmpeg"，不能当编码器

**【实测】**：`node_modules/electron/dist/ffmpeg.dll` 与 `release/win-unpacked/ffmpeg.dll` 都是 **3,097,600 字节**（打包产物里确实带着它）。对它做 ASCII 串扫描：

```
libavcodec     occurrences=1
h264           occurrences=2
vp9            occurrences=1
av1            occurrences=3
aac            occurrences=6
mp3            occurrences=6
ffmpeg version occurrences=0      <-- 没有版本串
Lavc           occurrences=0      <-- 没有 lavc 版本标识
version-looking strings: ffmpeg.dll.pdb / ffmpeg.dll
```

**【推断】**（明确标注为推断）：这是 Chromium 的媒体 DLL，为**解码/播放**服务，按需裁剪，导出的是 Chromium 自己的 `media` 内部接口，**不是 `ffmpeg` CLI，也不导出 `avcodec_find_encoder` 这类可复用的编码 API**。3 MB 的体积与"无版本串"支持这个判断。它的实际意义是：**将来真做出 MP4 后，Electron 的 `<video>` 播放侧大概率不需要任何新依赖**——但这一点我**没有实测**（需要在打包版渲染进程里真的播一次），列为待证。

它**不能**用来产出现有功能所需的编码字节。把 `ffmpeg.dll` 当"已经有 ffmpeg 了"是这个项目里最容易被误读的一条。

### 3.3 Node / Python 侧：有光栅化，没有编码

**【实测】**：

- `node v26.13.1`（注意：`README.md` 与 `docs/build-windows.md` 记录的是 `Node.js 24.22.3`，本机实际版本与之不同；**测试记录的环境应以仓库文档为准，不是本机**）。
- `Python 3.14.10` 存在，但 `README.md:7` 明确"**无需 Python、SurrealDB、Next.js 服务或 Docker**"，Python 不是产品运行时。
- **没有**任何 ffmpeg 的 Node 绑定。
- **有** `@napi-rs/canvas@1.2.1`（`apps/desktop/package.json` 的 dependencies），且**已经在用**：`apps/desktop/electron/ocr.mjs:44-51` 把 PDF 页渲染到 canvas 并 `return await canvas.encode('png')`，`extract.mjs:136-137` 通过 `CanvasFactory` 复用它。**也就是说 Electron 进程今天就有能力把"矢量/文本内容"画成 PNG 字节。**

这对路线③是关键正面证据：**"幻灯片对象 → PNG"这一步在 Node/Electron 侧已有依赖、已有先例**，不需要新增包体积。

**【实测】** 但 Node 侧**没有**任何编码器：`apps/desktop/electron/*.mjs|cjs` 里只有音频**扩展名白名单**（`file-imports.cjs:10-13` 的 `AUDIO_EXTENSIONS`）和播客音频的文件路径桥（`main.cjs:199` 的 `notebook:podcast-audio`），**没有任何转码/封装调用**。

### 3.4 Rust 侧：音频能解、视频全无

**【实测】** 仓库已有能力（正面证据）：

- `crates/notebook-audio-preprocess`：`pub fn preprocess(input, options) -> Result<PreparedAudio, AudioError>`，输出 `PreparedAudio { wav: Vec<u8>, metadata: AudioMetadata }`，`AudioMetadata` 含 `source_sample_rate_hz / source_channels / source_frames / source_duration / output_frames / output_duration`，注释明确"**Durations come from playable frame counts and sample rates**"。依赖 `hound 3.5.1` + `symphonia-bundle-mp3 0.6.1`。**这正是"用旁白真实时长驱动场景时长"所需的原语，已经存在。**
- `crates/notebook-subtitles`：`pub fn parse(bytes) -> Result<Subtitles, ParseError>`，`Formats` 与 `Cue` 结构齐全。**但只有解析，没有生成**——没有时间码写出能力。

**【实测】** 仓库**完全没有**的：

```
# 全仓 crates/**/*.rs 搜索，0 命中：
Command::new | std::process::Command | tokio::process     → 0 命中（没有任何子进程先例）
png | jpeg | resvg | image:: | Canvas                    → 0 命中
```

```
# 各 crate 的 Cargo.toml，0 命中：
image | png | font | resvg | canvas | rav1e | openh264 | vpx | ffmpeg
```

**结论（问题 1 的回答）**：本机**有**可用的完整编码器，且我已经实测它可以产出真实可播放成片（见第 5 节）。但把它带进产品意味着**引入一个 220 MiB 级的 GPL 外部程序，或引入 Rust 侧从未有过的图片/字体/编码依赖，或让 Electron 侧承担新的媒体职责**——三者都是架构级变更，不是"接一个 API"。

---

## 4. 问题 3：最小可播放产物长什么样

先给最短路径，再给我实测的等价链路数字。

### 4.1 用现有 `slides.rs` 对象 + 旁白产出**真实可播放**文件的最短路径

输入侧今天已经有的（**【实测】**读码）：

- `slides::load_deck` 返回 `{ pages: [{ position, objects: [{ id, kind, text, value, citation }] }] }`，`kind ∈ {title, chart, unit, citation, note}`（`slides.rs:64-89`、`:119-125`）。
- 旁白/字幕以纯文本由用户输入（`video.rs:46-55` 的 `SceneInput`，`check_line` 限制旁白 ≤1000 字、字幕 ≤2000 字）。
- TTS 输出：`podcast.rs:563-620` 的 `synthesize_saved_lines` 逐句调 `providers::synthesize_speech` 并把 MP3 字节**按字节追加**成一个文件。**注意：今天的播客音频没有分段时长、没有统一采样率**，不能直接当"每场旁白的时长来源"。

最短路径（7 步，标出每步今天是否有）：

| # | 步骤 | 今天的状态 | 需要的动作 |
|---|---|---|---|
| 1 | 冻结一场 = (page objects, narration, subtitle) + 依赖哈希 | **已有**（`video_scenes` 表 + `segment_sha256`） | 保留 |
| 2 | **把 page objects 光栅化成 1280×720 PNG** | **没有**。Rust 无光栅化器；Electron 侧有 `@napi-rs/canvas` 但没接过 slide IR | **新增**。最小做法：在 Electron 侧用已有 `@napi-rs/canvas` 画固定版式（标题行 + 数值 + 单位 + 引文脚注），导出 PNG 字节。**中文字形需要自带字体文件**——见第 6 节。 |
| 3 | **把这场旁白变成带真实时长的音频段** | **半有**：`notebook-audio-preprocess::preprocess` 能把 MP3/WAV 解成 mono PCM16 WAV 并给 `output_duration`，但播客链路还没有"逐句/逐段独立音频" | **新增**：TTS 按场（不是整篇）单独请求，逐场 `preprocess` 取真实时长。`podcast.rs` 的 `synthesize_saved_lines` 需要改成按段落盘。 |
| 4 | **用真实时长驱动画面时长** | 没有。今天写死 2000 ms/场 | 用第 3 步的 `output_duration` 逐场设置帧数。**这一步是"音画同步"的全部内容**，越晚做越贵。 |
| 5 | **编码 + 封装成 MP4**（视频轨 + 音频轨 + 字幕轨） | **没有，且是决策点** | 三种候选见第 5 节。字幕轨若走 `mov_text` 需要封装器支持；退一步也可以只做外挂 `.vtt`（今天 `vttc` 就是外挂思路，只是不在标准位置）。 |
| 6 | **生成真 VTT/SRT 时间码** | 没有写出能力（`notebook-subtitles` 只解析） | 用第 3 步逐段时长累加即可，很小。 |
| 7 | **用独立解码器验证"可播放"** | 没有。今天是自家 `decode_package` + Node 自写盒解析 | **新增**：断言"存在 video 流 + 至少解出 1 帧 + 音频时长与场景时长合计在容差内"。不能用自家解析器，也不能只看 ffprobe 退出码（见 2.1 的坑）。 |

**这就是"最小可播放产物"的全貌**：第 2、5、7 步是真正的空缺，其中**第 5 步是本文件要定界的核心**；第 2、7 步是"新依赖或新职责"问题；第 3、4、6 步是已有原语的小改造。

### 4.2 我实测的等价链路（证明技术侧没有悬念）

我用本机 ffmpeg 跑了一条与上面等价的链路：**3 张幻灯片静帧**（`drawtext` 渲染的 1280×720 PNG，代表第 2 步）+ **3 段真实时长不同的旁白**（1.700 / 2.400 / 3.100 秒 WAV，代表第 3 步）+ 用**真实时长**做 `-t` 与 `concat`（第 4 步）+ `libx264 + aac` 编码封装（第 5 步）+ 外挂 SRT 转 `mov_text` 字幕轨（第 6 步）。

**【实测】** 命令与结果：

```
# 逐段真实时长（ffprobe）
n1.wav duration=1.700000   n2.wav duration=2.400000   n3.wav duration=3.100000

# 编码 + 封装（libx264 preset medium crf 20，aac 128k）
encode 1080p-class 3-scene mux: 0.48 s

# 成片校验
{
  streams: [
    { codec_name: "h264",     codec_type: "video",    width: 1280, height: 720, r_frame_rate: "30/1", duration: "7.266667" },
    { codec_name: "aac",      codec_type: "audio",    duration: "7.200000" },
    { codec_name: "mov_text", codec_type: "subtitle", duration: "7.200000" }
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "7.266667", size: "138725" }
}
```

**读法**：7.2 秒 = 1.7+2.4+3.1，**画面时长严格由旁白真实时长决定**；三条轨齐全；138 KB；0.48 秒。**"画面对、音轨在、时长对、字幕可读"这件事本身没有任何技术困难——困难从头到尾只在"这个编码器从哪来"。**

**边界（诚实）**：这是我手写 ffmpeg 命令行跑出来的，**不是在 Rust 或 Electron 进程里跑出来的**；它证明的是"链路成立"，不是"产品里已经能跑"。而且它用的是**静帧**，不含任何动画、转场、字体度量、溢出检查。

---

## 5. 问题 2：三条候选路线的代价

### 5.0 先拆成两个独立轴（否则讨论会糊）

选路线之前必须先把两件事分开，它们是**独立**的：

- **轴 A：编码器从哪来** — ①捆绑外部 FFmpeg 程序 ／ ②Rust crate 内嵌编码器 ／ ③Node/Electron 侧媒体栈。
- **轴 B：编什么码** — H.264 ／ VP9 ／ AV1 ／ 无专利池的其它（如 FFV1、ProRes）。**轴 B 直接决定专利风险，与轴 A 无关**：捆绑 FFmpeg 用 `libx264` 和用 `libsvtav1`，专利处境完全不同。

下面每条路线都按任务要求的六项给结论。**所有"体积/构建复杂度/跨平台"都是【推断】，除非标明【实测】。**

### 5.1 路线①：捆绑 FFmpeg（外部程序）

| 项 | 结论 |
|---|---|
| 新增依赖与体积 | **【实测】** 本机 gyan `full_build` 静态构建：`ffmpeg.exe` 231,078,400 B、`ffprobe.exe` 230,862,848 B。**若两个都带 ≈ +440 MiB**（现安装包：`release/win-unpacked/Open Notebook Rust.exe` 250,807,296 B）。可以只要 `ffmpeg.exe`（编码 + 校验靠它自己 `-f null -`），但那 220 MiB 仍在。**压缩后能小多少，我未实测。** |
| 许可证 | **【公开】** FFmpeg 官方许可页：FFmpeg 本体是 **LGPL 2.1+**，"若使用了那些可选部分，**GPL 适用于整个 FFmpeg**"，并明确列出合规清单第 1 条"**Compile FFmpeg without `--enable-gpl` and without `--enable-nonfree`**"、第 18 条"**Make sure your program is not using any GPL libraries (notably libx264)**"。**【实测】** 本机这个构建带 `--enable-gpl --enable-version3`，**即 GPLv3 构建**——直接捆绑它意味着整个 FFmpeg 二进制按 GPLv3 分发，必须随包提供对应源码与构建配置。**换成 LGPL 构建**则可避开 GPL，但 LGPL 构建**没有 `libx264`**；FFmpeg 自带的 H.264 编码器只有依赖硬件/平台的 `h264_mf`(MediaFoundation)、`h264_vaapi`、`h264_nvenc` 等，**没有一个跨三端的纯软件默认 H.264 编码器**。 |
| H.264 专利 | **【公开】** FFmpeg 官方专利 Mini-FAQ：**"MPEG LA is vigilant and diligent about collecting for MPEG-related technologies"**，并指出"一旦你开始靠专利技术赚钱，专利持有者会来收许可费"。**这不构成法律意见，也无法从公开页面推出"本项目是否需要付费"。** 见第 6 节。 |
| 构建复杂度 | **【推断】** 低-中：CI 只需在打包前下载/校验一个固定版本二进制并放进 `extraResources`（`scripts/builder-config.cjs` 已有 `extraResources` 先例，今天放的是 Rust core sidecar 与两份许可文本）。**但**：三端 × 固定版本 × 校验哈希 × 随包源码/许可，是一套新的发布流水线；`docs/build-windows.md:49` 说明今天的 `verify-bundled-licenses.mjs` **只覆盖 tesseract.js 一个组件**。 |
| 跨平台 | **【推断】** 好，但要按 OS/arch 各固定一份构建（Windows/macOS/Linux × x64/arm64）。`README.md:94` 明确"Windows / macOS 目前仅配置了打包流程，尚未实机验证、签名或公证"。 |
| 能否只重建单场 | **能，而且这条路线最擅长**：逐场编码成独立片段（可 `-c copy` 拼接或重编码单段再 concat），只需保证 SPS/PPS 与 IDR 对齐。`video.rs` 现成的依赖哈希骨架可直接复用。 |
| 能否保证画面与旁白时序 | **能**：先用真实音频时长定 `-t`，再 `-shortest`/精确帧数；字幕时间码由同一份时长累加，音画天然对齐。**这是三条路线里最省事的一条。** |

### 5.2 路线②：用 Rust crate 直接编码

**【公开】** crates.io API（我实际抓取，数值为抓取当时）：

| crate | 最新版 | 声明许可证 | 累计下载 | 最后发布 | 性质 |
|---|---|---|---|---|---|
| `rav1e` | 0.8.1 | **BSD-2-Clause** | 68,566,505 | 2025-06-16 | AV1 编码器。features：`default=["binaries","asm","threading","signal_support","git_version"]`，`"asm":["nasm-rs","cc"]`。`linecounts`：Assembly 147,805 行 / Rust 55,649 行——**不是纯 Rust**，是 Rust + 大量手写汇编；关掉默认 features 里的 `asm` 可得到纯 Rust 构建（**性能代价我未实测**）。 |
| `openh264` | 0.9.10 | **BSD-2-Clause** | 2,904,346 | 2026-11-10 | H.264 编码/解码的 idiomatic 绑定。features：`default=["source"]`、`"source":["openh264-sys2/source"]`、`libloading`——**默认是从 C 源码编译 OpenH264**（需要 C 工具链），或用 `libloading` 动态加载。 |
| `vpx-encode` | 0.6.2 | **MIT** | 223,741 | **2022-08-31** | "Rust interface to libvpx encoder"，**只有 260 行 Rust**，底层是 `env-libvpx-sys` → **需要系统/构建出 libvpx**。已近 4 年未更新。 |

| 项 | 结论 |
|---|---|
| 新增依赖与体积 | **【推断】** 比路线①小一个数量级（静态库，MB 级而非 220 MiB 级），**但我没有实测任何体积数字**。`openh264` 默认从源码编译→构建时要 C 工具链；`vpx-encode` 要 libvpx；`rav1e` 要 nasm（除非关 `asm`）。**这三条都会给 `docs/build-windows.md` 的构建环境表加行。** |
| 许可证 | **代码许可证都友好**（BSD-2 / MIT），与仓库根 `Cargo.toml` 的 `license = "MIT"` 不冲突。**但许可证 ≠ 专利许可**——见第 6 节，这是本路线最大的坑。 |
| 构建复杂度 | **【推断】** 高。除了编译 C/汇编依赖，**还必须自己写 MP4 封装器**：仓库今天没有 muxer，且现有的 `moov` 就是"自己写封装写错了"的实证。H.264 进 MP4 需要正确的 `avcC` 配置记录、SPS/PPS、`stbl` 时间表；AV1 进 MP4 需要 `av1C`。**这是本路线最容易被低估的工作量。** （crates.io 上存在 `mp4` / `async-mp4` / `oxideav-mp4` 等 muxer crate，**我没有验证它们对 H.264/AV1 写入的成熟度**，列为未确证。） |
| 跨平台 | **【推断】** 纯 Rust 部分好；`openh264`(C)、`vpx-encode`(libvpx) 都要三端各自的 C 构建；`rav1e` 的汇编要三端各自的 asm 工具链。**三端 × 两种工具链**是新增的 CI 成本。 |
| 能否只重建单场 | **能**（同路线①，逐场独立编码）。AV1 逐段拼接要注意序列头一致性。 |
| 能否保证画面与旁白时序 | **能**，时序控制与编码器无关，取决于第 4 节的步骤 3–4。 |
| **验证怎么办** | **新问题**：这条路线的卖点是不带外部程序，那"用独立解码器验证可播放"就必须靠 Rust 解码器（如 `openh264` 的解码侧、或 AV1 的 `dav1d` 绑定）或只在 CI 里用 ffmpeg 验证。**二者都要额外设计，任务书里没有这一项。** |

### 5.3 路线③：Node / Electron 侧已有的媒体栈

| 项 | 结论 |
|---|---|
| 新增依赖与体积 | **最小**：`@napi-rs/canvas@1.2.1` **已经在 dependencies 里**（`apps/desktop/package.json`），`ocr.mjs:49` 已在 `canvas.encode('png')`。**"幻灯片对象 → PNG"零新增体积。**【实测】但它**不提供任何编码器**。 |
| 许可证 | **【公开】** 仓库自己的 `agent-handoff/review/19_OPEN_SOURCE_LICENSE_REVIEW.md:14` 已记录 `@napi-rs/canvas 1.2.1` 为 MIT（依据是 lock 记录）。**路线③本身不新增许可问题**——除非为了编码而引入外部编码器（那就退回路线①或②）。 |
| 构建复杂度 | **【推断】** 低：只是把已有 canvas 用在 slide IR 上 + 一个进程间接口。**但它解决不了第 4 节第 5 步。** |
| 跨平台 | **【推断】** 好（Electron 自带 。**但 Chromium 的 `ffmpeg.dll` 不能当编码器**（3.2 节）。 |
| 能否只重建单场 | 光栅化侧能。编码侧取决于最终选谁。 |
| 能否保证画面与旁白时序 | 光栅化侧能（PNG 是静帧）；时序仍需第 4 节步骤 3–4。 |

**路线③的真实定位**：它**不是**一条"编码"路线，而是**路线①/②的前置步骤**（产出 PNG）。把它当成独立候选会掩盖"编码器仍然没有着落"这个事实。**唯一例外的用法**：如果允许"不经编码"的交付（见第 7 节 S0.5），路线③足够撑起一个诚实的分镜预览。

### 5.4 三路线横向对比（决策表）

| | ①捆绑 FFmpeg | ②Rust crate 内嵌 | ③Node/Electron 现有栈 |
|---|---|---|---|
| 体积代价 | **实测 ≈+220 MiB/个可执行文件** | **推断** MB 级（未实测） | 0（只做 PNG） |
| 代码许可证 | 【公开】LGPL2.1 或 GPLv3，取决于构建 | BSD-2 / MIT | 已有依赖，MIT |
| **专利风险** | 与 FFmpeg 无关，**取决于编什么码** | 同左 | 无（不编码） |
| 构建复杂度 | 低-中（拉二进制 + 校验 + notices） | **高**（C/asm 工具链 + 自写 muxer） | 低 |
| 三端 | 按 OS/arch 各固定一份 | 三端各编一次 C/asm | 好 |
| 只重建单场 | **能** | 能 | 只到 PNG |
| 保证音画时序 | **能**（最省事） | 能 | 不适用 |
| 独立验证可播放 | `ffmpeg -f null -` 即可 | **要额外的 Rust 解码器或 CI-only 验证** | 不适用 |
| 最像"加个依赖"的 | ✔ | ✘ | ✔（但它不等于能出视频） |

---

## 6. 问题 4：许可证与分发（T24 增补）

> **本节所有内容都是资料整理与风险提示，不是法律意见，也无法替代法务判断。** 我**没有**下载任何二进制、**没有**核对任何最终分发物、**没有**读到任何专利池的现行许可条款原文。

`agent-handoff/review/19_OPEN_SOURCE_LICENSE_REVIEW.md:16` 已经预留了一行"未来媒体渲染、模型服务"，要求"FFmpeg 若随包，记录 build config、依赖、对应源码与交付方式；**先确认拟使用编码器的分发条件**"。本节就是把那行拆成可执行条目。

**【实测】** 现状：T24 的落地脚本 `scripts/verify-bundled-licenses.mjs` 里只有 `const COMPONENT = 'tesseract.js'`，注释写着 "First component of the eventual release dependency inventory. T24 extends this list."**即许可清单今天只覆盖一个组件。

### 6.1 增补条目（建议直接并入 T24 清单）

| 组件 | 我确证的部分 | 我**无法**确证的部分（需法务确认） |
|---|---|---|
| **FFmpeg 本体** | **【公开】** [ffmpeg.org/legal.html](https://ffmpeg.org/legal.html)：主体 LGPL 2.1+；带 GPL 可选部分时"GPL applies to all of FFmpeg"；官方合规清单要求 **不使用 `--enable-gpl` / `--enable-nonfree`**、动态链接、随包附源码（含 configure 行与 `git diff`）、在 about box 与下载页标注。 | ① 本项目**最终选哪个构建**（LGPL 还是 GPL）尚未决定，因此义务范围未定。② GPL 二进制与 MIT 应用**以子进程方式聚合**是否被认定为衍生作品——**这是法律问题，我不能确证**。③ "FFmpeg 源码托管与二进制同一个 webserver"这类条款在 Electron 分发模型下的具体满足方式。 |
| **H.264（`libx264` / OpenH264 / 硬件编码器）** | **【公开】** [openh264.org/faq.html](https://www.openh264.org/faq.html)：**"If I use the source code in my product, and then distribute that product on my own, will Cisco cover the MPEG LA licensing fees which I'd otherwise have to pay? — **No.** Cisco is only covering the licensing fees for its own binary module, and products or projects that utilize it must download it at the time the product or project is installed"**。即：**自编译/随包内嵌 OpenH264 ≠ 有专利覆盖**；Cisco 只为其在安装时单独下载的二进制模块付费。同页承认 Cisco **不保证**未来的其它专利主张。 | ① H.264 专利池中哪些专利对本项目所在司法辖区、在 2026-12 仍有效——**未确证**。② 免费/开源产品是否落入许可义务——**未确证**。③ 若采用硬件编码（`h264_mf`/`nvenc`/`vaapi`），专利责任落在哪一方——**未确证**。 |
| **VP9（libvpx）** | **【公开】** `vpx-encode` crate 自身 MIT；libvpx 是 BSD 系（**我未抓取 libvpx 的 LICENSE 原文，未确证**）。 | VP9 是否有第三方专利主张、以及它们的现行状态——**未确证**（我不采信记忆，也不采信本次搜索到的二手页面）。 |
| **AV1（rav1e / SVT-AV1 / libaom / libsvtav1）** | **【公开】** crates.io：`rav1e 0.8.1` 声明 **BSD-2-Clause**。SVT-AV1 的许可在历史上多次变更（BSD-2-Clause-Patent → Clear BSD），**我只看到二手提交记录，未抓取官方 LICENSE 原文**。 | ① AV1 的 [AOMedia Patent License 1.0](https://www.aomedia.org/license/patent) 覆盖范围是否满足本项目的分发形态——**未确证**（**我未抓取该条款原文**）。② 三端解码兼容性（老设备能否播放 AV1）——**未实测**。 |
| **字体** | **【实测】** 本机存在 `C:\Windows\Fonts\msyh.ttc`（微软雅黑）、`simsun.ttc`（宋体）、`arial.ttf`；**本机存在 ≠ 可以随包分发**。 | 任何中文字体随安装包分发的授权链——**未确证**。`19_OPEN_SOURCE_LICENSE_REVIEW.md` 已经把"模型和字体按版本建清单"列为要求，但**没有任何字体条目**。**如果第 4 节第 2 步要在产品内渲染中文，这一项必须先解决**，否则渲染会退化成"依赖用户机器上恰好有字体"。 |
| **外部媒体程序调用** | **【公开】** `agent-handoff/review/11_STUDIO_AND_ARTIFACT_ENGINE.md:91` 已提出"外部媒体程序固定版本并以受控参数调用"。 | 固定版本 + 哈希 + 受控参数的具体机制，以及它与 T22（受限分析/外部技能）的隔离边界如何复用——**未确证，属设计空白**。 |

### 6.2 需要法务确认的三件事（**明确列出，我不下结论**）

1. **H.264 是否可用**：如果最终要产出 H.264 MP4 并随安装包分发能编码 H.264 的软件，是否需要以及由谁支付专利池许可费。**这个答案直接决定轴 B 选 H.264 还是 AV1/VP9，也直接决定 T15 的成本。**
2. **GPL 聚合边界**：以子进程方式调用 GPLv3 的 `ffmpeg.exe`，是否会被认定为与 MIT 应用构成衍生作品。**这决定路线①能否用现成的 GPL 构建。**
3. **字体与用户论文图的分发权**：产品内渲染中文所需的字体能否随包，以及从论文导入的图表能否随视频交付件复制（`11_STUDIO_AND_ARTIFACT_ENGINE.md:105` 已要求"复用原图时保存……可否随交付件复制"，但没有任何实现或清单）。

**在法务给出结论之前，"真实编码链路"的验收无法被有依据地签署。** 这是我不建议把它并入 T15 的第一条理由。

---

## 7. 问题 5：诚实的新定界

把 T15 拆成四段。每段给**可验收行为**、**量级**（【推断】人日，含理由）、**依赖**。

### S0 · 骨架（现状，已存在）

**已有的、真实的**：分场；每场绑定 `slide_text + narration + subtitle` 并算 `segment_sha256`；改一场只重建一场（`publish` 的 sha 比对 + `rebuilt` 标记，`video.rs:260-290`、`:307-337`）；`video_renders/video_scenes` 两表落库；前端有"只重建这一场"按钮（`SlideEditor.tsx:91`）。

**量级**：0（已完成）。

**必须同时做的事（诚实成本）**：今天的 `decodable:true` 与"生成叙述视频"按钮文案是**名不副实**。把它降级为诚实的说法（例如 `container_self_check: true` 或直接删掉该字段、按钮改叫"分镜预览"）是一张**独立的小票**，见 S0.5。

### S0.5 · 诚实降级（**建议立即做，不需要任何新依赖**）

**可验收行为**：

1. 接口不再返回 `decodable:true`；或返回一个**语义明确**的字段（如 `"container_parsed_by": "self"`），且 `README.md` 不再暗示可播放。
2. 产出的东西**叫它本来的名字**：分镜预览（每场一张 PNG 或一段带真实时长的音频 + 外挂 `.vtt`），而不是 MP4。
3. 旁白时长**是真的**：用 `notebook-audio-preprocess::preprocess` 的 `output_duration` 逐场测量，替代写死的 2000 ms（`video.rs:210`）。
4. 字幕时间码**是真的**：由第 3 条的时长累加生成标准 VTT（需要给 `notebook-subtitles` 加一个 writer）。
5. 测试不再自证：删掉 `tests/video.test.mjs` 里"断言我自己的字节布局"的部分，换成"时长由真实音频决定"的可测断言。

**量级**：**2–4 人日**【推断】。理由：第 3 条要拆 `podcast.rs` 的逐句落盘；第 4 条是小功能；第 1、2 条是文案 + 接口字段 + 测试改名；第 5 条要重写一个测试文件。**不新增任何依赖。**

**依赖**：无。**这是唯一一段今天就能闭合并通过验收的。**

### S1 · 可播放（真实编码）

**可验收行为**（每条都必须能被**外部解码器**证实，不能自家解析）：

1. 产出文件被 `ffprobe` 报告**同时存在 `codec_type=video` 与 `codec_type=audio` 两条流**。
2. **至少解出 1 帧**（`ffmpeg -f null -` 成功，不出现 `Output file does not contain any stream`）。
3. **总时长与各场真实旁白时长之和在容差内**（例如 ±100 ms），且字幕时间码与之一致。
4. 改一场后，**未被改动场次的字节/哈希不变**，最终成片重新封装成功（复用 S0 的哈希骨架）。
5. **失败不冒充成功**：编码器缺失/失败时任务显式失败，不发布半成品、不写 `decodable`。
6. `docs/validation.md` 记录**一次真机 RTF**（渲染秒数 / 成片秒数）与峰值内存——**但不作性能承诺**（`11_STUDIO_AND_ARTIFACT_ENGINE.md:101` 明确"先测真实笔记本的耗时、峰值内存、温升后再给性能承诺"）。

**量级**：**单模板 6–10 人日**【推断】。拆解：

| 子项 | 人日【推断】 | 说明 |
|---|---|---|
| 编码路径接入（按路线①计） | 2–4 | 逐场编码 + 拼接 + 音频混入 + 字幕轨；路线②要 ×1.5–2（自写 muxer） |
| 幻灯片 → PNG 光栅化 | 1–2 | 复用 `@napi-rs/canvas`；**中文字体分发是隐藏成本** |
| 真实时长驱动的时序 + VTT 写出 | 1–2 | 复用 `notebook-audio-preprocess` |
| **外部解码器验收门禁** | 1–2 | 含 CI 侧依赖引入（今天 CI 只有 `windows-2025`，`docs/build-windows.md` 未涉及媒体工具） |
| 失败路径 / 取消 / 清理 | 1 | 复用 `jobs.rs` |

**再补一个模板**（例如竖屏 Short）：**+2–3 人日**（布局 + 时长策略 + 字幕节奏）。

**依赖**：**必须先有第 6.2 节的第 1、2 条法务结论**，以及"轴 B 编什么码"的决定。**没有这个决定，S1 无法开工。**

### S2 · 可编辑单场（真实）

**可验收行为**：

1. 改一场的旁白 → **只有该场重新编码**，其它场的**编码后字节**不变（不是"标记为未重建"，而是字节真的不变）。
2. 改一场的字幕 → 不触发任何视频重编码（只重生成字幕轨/外挂文件）。
3. 重新封装后 `ffprobe` 仍满足 S1 的 1–4 条。
4. 失败回滚：重编码失败时保留上一版成片，任务标失败。

**量级**：**3–5 人日**【推断】。理由：S0 的哈希骨架 + S1 的逐场编码已经让这件事"接近免费"；真正的工作在拼接（`-c copy` 拼接需要 SPS/PPS 一致与 IDR 对齐）与失败回滚。**这一段是我认为整个 T15 里性价比最高的。**

**依赖**：S1。

### S3 · 电影式 + 参数动画（**独立实验，不要混进 T15 的验收**）

任务书引用的 backlog T15 `definition_of_done` 里含"**一类参数动画**"，而 T18 已经把 Cinematic 单列为 P3 实验（10–25 人日，且**有** `estimate_scope` 说明）。`11_STUDIO_AND_ARTIFACT_ENGINE.md:97-103` 也明确"三类视频应有独立出口"，并要求"未衡量模型或授权成本前不给质量/时长承诺"。

**我的定界**：把"参数动画"从 T15 的 DoD 里**拿出来**，理由是它与 S1/S2 没有共享的工作面：

- 参数动画（比例尺、公式推导、时间序列、参数扫描）需要的是**一个受限的动画数据规范 + 逐帧确定性渲染**，与"幻灯片静帧 + 音频"几乎不共享代码；
- 它不需要 TTS 时序（画面驱动或参数驱动），不需要分镜审阅；
- 它的验收是"给定参数与固定帧率，输出可复现"，**与 S1 的验收不同类**。

**量级**：**参数动画一类 6–12 人日**【推断】；Cinematic 保持 T18 的 10–25 人日不变。

**可验收行为（参数动画）**：同一份动画规范 + 同一个参数集，两次渲染**逐帧哈希一致**；图表数字与来源表格数值一致；不引入本地 shell；导出视频 + 动画规范 + 输入表三件套。

### 7.1 对 backlog 10–20 人日的调整与理由

backlog `T15.estimated_engineer_days = "10–20"`，`definition_of_done` 含**三样交付物**："分镜可审；**两种**视频模板和**一类**参数动画能稳定导出并恢复；测 RTF。"

**我的结论：10–20 人日覆盖不住它自己写的 DoD，而且漏掉了前置决策成本。**【推断】依据：

| DoD 条款 | 我的估算【推断】 |
|---|---|
| 一种视频模板（S1） | 6–10 |
| 第二种模板 | +2–3 |
| 一类参数动画（S3） | +6–12 |
| 分镜审阅 UI（`StoryboardEditor.tsx`，backlog 的 `proposed_new_files`）+ 渲染清单/恢复 | +4–7 |
| RTF / 性能基线（T19 交叉） | +2–3 |
| **合计** | **20–35 人日** |

**且这 20–35 不含**：编码器与许可决定（无法估工）、字体分发授权、三端分发与签名（属 T23）、CI 引入并固定媒体工具、外部解码器验收门禁。

**调整建议**：把 T15 标注为 **"两种模板 + 一类参数动画" ≈ 20–35 人日，且以编码器/许可决定为硬前置**；或者**按 S0.5 / S1 / S2 / S3 拆成四张票**，各自独立估算与验收。**我推荐后者**——理由与 T18/T21/T22 已有 `estimate_scope` 字段的理由相同：不拆就会让"10–20 人日"继续掩盖一个未决策的事项。

### 7.2 如果结论是"当前条件下不该做真实编码"

**那就那样写。** 代价如下，我把它算清楚：

- **代价 1（对外承诺收缩）**：`README.md` 需要移除/改写"生成叙述视频"相关表述，`SlideEditor.tsx` 的按钮文案要改。**这是诚实成本，不是损失。**
- **代价 2（功能缺口）**：使用者拿不到可分享的视频，只有分镜 PNG + 音频 + VTT。对"讲解视频"这个上游产品预期（`original-brief.txt:649-681` 的 9.B）是**未交付**。
- **代价 3（返工风险）**：如果以后再上真实编码，S0.5 里"真实时长 + 真实时间码"的工作**不会浪费**（S1 直接复用），但 S0.5 里"命名降级"的文案工作会重做一次。**这个返工很小（<1 人日）。**
- **反向代价（如果不降级继续维持现状）**：**继续对外宣称有视频能力而产出不可播放文件，是这个项目当前最大的一处名不副实**（任务书与审计均如此定性）。任何评审者只要跑一次 `ffprobe`（本文件第 2.1 节的 3 条命令）就会发现。**这个代价远高于降级的代价。**

---

## 8. 复现命令（我实际跑过的，**【实测】**）

```powershell
# 1) 探测工具
where.exe ffmpeg; where.exe ffprobe; where.exe node; where.exe python
ffmpeg -version            # 首行 + configuration 行（关键：--enable-gpl --enable-version3）
ffmpeg -hide_banner -encoders | Select-String "libx264|libsvtav1|librav1e|libvpx-vp9|aac |libmp3lame"

# 2) 二进制体积（测"捆绑代价"）
(Get-Item (Get-Command ffmpeg).Source).Length        # 231,078,400
(Get-Item (Get-Command ffprobe).Source).Length       # 230,862,848
(Get-Item 'node_modules\electron\dist\ffmpeg.dll').Length   # 3,097,600

# 3) 复刻 video.rs 的封装字节并交给真实解码器
#    脚本见 %TEMP%\t15_probe\gen_notebook_video.cjs（逐字段复刻 package_mp4/moov，未改语义）
node $env:TEMP\t15_probe\gen_notebook_video.cjs
ffprobe -v error -show_entries stream=index,codec_type,codec_name -of csv=p=0 $env:OUT
#   → 0,unknown,data
ffprobe -v error -show_entries format=duration,nb_streams -of default=nw=1 $env:OUT
#   → nb_streams=1 / duration=N/A
ffmpeg -hide_banner -i $env:OUT -f null -
#   → Stream #0:0[0xffffffff]: Data: none / Output file does not contain any stream

# 4) 等价最短链路（3 静帧 + 3 段不同真实时长旁白 → 真 MP4）
ffprobe -v error -show_entries format=duration -of csv=p=0 n1.wav   # 1.700000 / 2.400000 / 3.100000
ffmpeg -loop 1 -t 1.7 -i s1.png -loop 1 -t 2.4 -i s2.png -loop 1 -t 3.1 -i s3.png `
       -i n1.wav -i n2.wav -i n3.wav `
       -filter_complex "[0:v]fps=30,format=yuv420p[v0];[1:v]fps=30,format=yuv420p[v1];[2:v]fps=30,format=yuv420p[v2];[v0][v1][v2]concat=n=3:v=1:a=0[v];[3:a][4:a][5:a]concat=n=3:v=0:a=1[a]" `
       -map "[v]" -map "[a]" -c:v libx264 -preset medium -crf 20 -c:a aac -b:a 128k -movflags +faststart final.mp4
#   → 0.48 s；ffprobe: h264 1280x720 30/1 (7.266667) + aac (7.2) + mov_text (7.2)；138,725 B

# 5) 仓库侧静态证据
Get-ChildItem crates -Recurse -Filter *.rs | Select-String "Command::new|std::process::Command"
Get-ChildItem crates -Recurse -Filter *.rs | Select-String "png|jpeg|resvg|image::|Canvas"
Get-ChildItem crates -Recurse -Filter Cargo.toml | Select-String "image|png|font|resvg|ffmpeg|openh264|rav1e|vpx"
Select-String -Path scripts\verify-bundled-licenses.mjs -Pattern "COMPONENT"
```

（第 5 节末的 crate 数据来自 crates.io API：`https://crates.io/api/v1/crates/rav1e`、`.../openh264`、`.../vpx-encode`，抓取时间 2026-12-08。）

---

## 9. 我无法确证的部分（明确列出）

1. **任何跨平台结论**。本文件所有探测都在**一台 Windows x64 机器**上完成。macOS/Linux 的编码器可用性、体积、构建成本**未实测**；`README.md:94` 自己写的是"Windows / macOS 目前仅配置了打包流程，尚未实机验证、签名或公证"，`README.md:42` 说"Windows NSIS 构建与解包版启动已通过回归，签名与公证另行验收"——**即只有 Windows 解包版启动有回归记录，三端的媒体能力一个都没验过。**
2. **任何分发物结论**。我**没有**解包任何 NSIS/DMG/AppImage，没有核对 notices 与实物是否对应。T24 的缺口（只覆盖 1 个组件）是读码结论，不是实物核对结论。
3. **专利与法律结论**。见第 6.2 节三条。我**没有**抓取 MPEG LA / VIA LA 的现行条款原文，**没有**抓取 AOMedia Patent License 1.0 原文，**没有**取得任何法务意见。本文件里"应咨询法务"不是免责套话，是**字面意思**。
4. **`ffmpeg.dll` 的功能边界**是【推断】。我只做了体积与字符串扫描，**没有**反查导出表，**没有**在打包版渲染进程里真的播放一次 MP4 来验证"未来播放侧不需要新依赖"。
5. **Rust 编码器的真实体积、编译时长、编码速度**全部未实测。`rav1e` 关掉 `asm` 后的性能损失、`openh264` 从源码编译在三端的可行性与耗时，都是**未确证**。
6. **MP4 muxer crate 的成熟度**未确证。我只看到 crates.io 上存在 `mp4`/`async-mp4`/`oxideav-mp4` 等条目（**通过搜索页二手信息**），**没有**读它们的 API、**没有**验证 H.264/AV1 写入。
7. **CI 侧是否已有 ffmpeg**。`docs/build-windows.md` 与 workflow 里**没有**任何媒体工具条目（【实测】只有 `runs-on: windows-2025`）。`windows-2025` runner 镜像是否自带 ffmpeg，**我未去核对镜像清单**。
8. **中文渲染的字体现状**。【实测】只证明本机 `msyh.ttc`/`simsun.ttc` 存在；产品内当前**没有任何字体依赖**（Rust 0 命中、`apps/desktop/src/*.tsx` 0 命中 `canvas|svg`）。字体分发的授权链完全未确证。
9. **`node v26.13.1` 与仓库文档记录的 `24.22.3` 不一致**。我不判断哪个是"正确的"，只记录差异：**验证环境应以仓库记录为准，不是本机**。
10. **HEAD 已从任务书的 `c33d4c1` 前进到 `415fce0`**。我核实了 `video.rs` 未变（369 行、diff 为空），但**没有**核实其他 agent 的提交是否影响了本文件引用的其它文件。

---

## 10. 给主事人的决定（一句话）

**先批 2–4 人日做 S0.5 诚实降级（真实旁白时长 + 真实字幕时间码 + 改名，零新增依赖），同时把"真实编码"另立一张以法务对"H.264 专利"与"GPL 子进程聚合"两问的结论为硬前置的票（单模板 6–10 人日、第二个模板 +2–3、参数动画另算 6–12）；不要继续把这件事挂在 T15 现有的 10–20 人日里。**
