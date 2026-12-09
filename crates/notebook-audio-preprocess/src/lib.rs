#![forbid(unsafe_code)]
#![doc = include_str!("../README.md")]

use std::{fmt, io::Cursor, time::Duration};

mod mp3;
mod wav;

/// Absolute input byte ceiling (100 MiB).
pub const MAX_INPUT_BYTES: usize = 100 * 1024 * 1024;
/// Absolute playback duration ceiling.
pub const MAX_DURATION: Duration = Duration::from_secs(30 * 60);
/// Absolute output byte ceiling (64 MiB), including the WAV header.
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;
/// The default output rate, in Hertz.
pub const DEFAULT_TARGET_SAMPLE_RATE_HZ: u32 = 16_000;
const PCM_WAV_HEADER_BYTES: u64 = 44;

/// Recognized source containers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioFormat {
    Wav,
    Mp3,
}

/// Output settings for [`preprocess`].
#[derive(Debug, Clone, Copy)]
pub struct PreprocessOptions {
    /// Output rate in Hertz, from 8,000 through 48,000 inclusive.
    pub target_sample_rate_hz: u32,
    /// Reject a whole input larger than this or [`MAX_INPUT_BYTES`].
    pub max_input_bytes: usize,
    /// Reject source playback longer than this or [`MAX_DURATION`].
    pub max_duration: Duration,
    /// Reject a complete output WAV larger than this or [`MAX_OUTPUT_BYTES`].
    pub max_output_bytes: usize,
}

impl Default for PreprocessOptions {
    fn default() -> Self {
        Self {
            target_sample_rate_hz: DEFAULT_TARGET_SAMPLE_RATE_HZ,
            max_input_bytes: MAX_INPUT_BYTES,
            max_duration: MAX_DURATION,
            max_output_bytes: MAX_OUTPUT_BYTES,
        }
    }
}

/// Durations come from playable frame counts and sample rates, rounded down to
/// nanoseconds. One frame contains one sample per channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioMetadata {
    pub source_format: AudioFormat,
    pub source_sample_rate_hz: u32,
    pub source_channels: u16,
    pub source_frames: u64,
    pub source_duration: Duration,
    pub output_sample_rate_hz: u32,
    pub output_frames: u64,
    pub output_duration: Duration,
}

pub struct PreparedAudio {
    /// Complete mono PCM16 RIFF/WAVE file, including its header.
    pub wav: Vec<u8>,
    pub metadata: AudioMetadata,
}

impl fmt::Debug for PreparedAudio {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreparedAudio")
            .field("wav_bytes", &self.wav.len())
            .field("metadata", &self.metadata)
            .finish()
    }
}

/// Errors contain no file paths, tag contents or sample bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioError {
    UnsupportedFormat,
    UnsupportedEncoding,
    UnsupportedSourceRate,
    UnsupportedChannelCount,
    EmptyAudio,
    InvalidAudio,
    InvalidTargetRate,
    LimitExceeded(AudioLimit),
    AllocationFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioLimit {
    InputBytes,
    SourceDuration,
    OutputBytes,
}

impl fmt::Display for AudioError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnsupportedFormat => "expected RIFF/WAVE or MPEG Layer III audio",
            Self::UnsupportedEncoding => "unsupported audio encoding",
            Self::UnsupportedSourceRate => "source rate must be from 8,000 to 192,000 Hz",
            Self::UnsupportedChannelCount => "only mono and stereo inputs are supported",
            Self::EmptyAudio => "no playable audio frames",
            Self::InvalidAudio => "audio is malformed or incomplete",
            Self::InvalidTargetRate => "output rate must be from 8,000 to 48,000 Hz",
            Self::LimitExceeded(AudioLimit::InputBytes) => "input exceeds the byte limit",
            Self::LimitExceeded(AudioLimit::SourceDuration) => "audio exceeds the duration limit",
            Self::LimitExceeded(AudioLimit::OutputBytes) => {
                "output WAV would exceed the byte limit"
            }
            Self::AllocationFailed => "could not allocate the output WAV",
        })
    }
}

impl std::error::Error for AudioError {}

/// Normalize an in-memory audio file without accessing files or the network.
///
/// Downmixes stereo by averaging the channels, then performs area-weighted
/// resampling. Output length is the source duration rounded up to an output
/// frame; the final fractional window is averaged without zero padding.
pub fn preprocess(input: &[u8], options: PreprocessOptions) -> Result<PreparedAudio, AudioError> {
    if !(8_000..=48_000).contains(&options.target_sample_rate_hz) {
        return Err(AudioError::InvalidTargetRate);
    }
    if input.len() > options.max_input_bytes.min(MAX_INPUT_BYTES) {
        return Err(AudioError::LimitExceeded(AudioLimit::InputBytes));
    }
    if input.is_empty() {
        return Err(AudioError::EmptyAudio);
    }
    if input.starts_with(b"RIFF") {
        match input.get(8..12) {
            Some(b"WAVE") => return wav::decode(input, options),
            None => return Err(AudioError::InvalidAudio),
            _ => (),
        }
    }
    if input.starts_with(b"ID3") || matches!(input, [0xff, second, ..] if second & 0xe6 == 0xe2) {
        return mp3::decode(input, options);
    }
    Err(AudioError::UnsupportedFormat)
}

/// Verifies the canonical mono PCM16 WAV format emitted by the normalizer.
pub fn normalized_frame_count(input: &[u8], rate: u32) -> Result<u64, AudioError> {
    let header = PCM_WAV_HEADER_BYTES as usize;
    if !(8_000..=48_000).contains(&rate)
        || input.len() < header
        || input.len() > MAX_OUTPUT_BYTES
        || input.get(..4) != Some(b"RIFF")
        || input.get(8..16) != Some(b"WAVEfmt ")
        || input.get(36..40) != Some(b"data")
    {
        return Err(AudioError::InvalidAudio);
    }
    let (fmt, data) = wav::wave_chunks(input)?;
    if fmt.len() != 16
        || fmt[0..4] != [1, 0, 1, 0]
        || fmt[4..8] != rate.to_le_bytes()
        || fmt[8..12] != (rate * 2).to_le_bytes()
        || fmt[12..16] != [2, 0, 16, 0]
        || input.len() - header != data.len()
        || data.is_empty()
        || !data.len().is_multiple_of(2)
    {
        return Err(AudioError::InvalidAudio);
    }
    Ok((data.len() / 2) as u64)
}

/// Joins normalized audio without inserting headers between its samples.
pub fn concatenate_prepared(
    clips: &[PreparedAudio],
    max_output_bytes: usize,
) -> Result<Vec<u8>, AudioError> {
    let first = clips.first().ok_or(AudioError::EmptyAudio)?;
    let rate = first.metadata.output_sample_rate_hz;
    let header = PCM_WAV_HEADER_BYTES as usize;
    let limit = max_output_bytes.min(MAX_OUTPUT_BYTES);
    let mut length = header;
    for clip in clips {
        let frames = normalized_frame_count(&clip.wav, rate)?;
        if clip.metadata.output_sample_rate_hz != rate || clip.metadata.output_frames != frames {
            return Err(AudioError::InvalidAudio);
        }
        length = length
            .checked_add(clip.wav.len() - header)
            .filter(|length| *length <= limit)
            .ok_or(AudioError::LimitExceeded(AudioLimit::OutputBytes))?;
    }
    let mut wav = Vec::new();
    wav.try_reserve_exact(length)
        .map_err(|_| AudioError::AllocationFailed)?;
    wav.extend_from_slice(&first.wav[..header]);
    for clip in clips {
        wav.extend_from_slice(&clip.wav[header..]);
    }
    wav[4..8].copy_from_slice(&((length - 8) as u32).to_le_bytes());
    wav[40..44].copy_from_slice(&((length - header) as u32).to_le_bytes());
    Ok(wav)
}

fn normalize(
    source: Source,
    options: PreprocessOptions,
    decode: impl FnOnce(&mut Normalizer<'_>) -> Result<(), AudioError>,
) -> Result<PreparedAudio, AudioError> {
    if !(8_000..=192_000).contains(&source.rate) {
        return Err(AudioError::UnsupportedSourceRate);
    }
    if !(1..=2).contains(&source.channels) {
        return Err(AudioError::UnsupportedChannelCount);
    }
    if source.frames == 0 {
        return Err(AudioError::EmptyAudio);
    }
    let max_duration = options.max_duration.min(MAX_DURATION);
    if u128::from(source.frames) * 1_000_000_000 > max_duration.as_nanos() * u128::from(source.rate)
    {
        return Err(AudioError::LimitExceeded(AudioLimit::SourceDuration));
    }
    let output_frames =
        (source.frames * u64::from(options.target_sample_rate_hz)).div_ceil(u64::from(source.rate));
    let output_bytes = PCM_WAV_HEADER_BYTES + output_frames * 2;
    let max_output = options.max_output_bytes.min(MAX_OUTPUT_BYTES) as u64;
    if output_bytes > max_output {
        return Err(AudioError::LimitExceeded(AudioLimit::OutputBytes));
    }
    let mut wav = Vec::new();
    wav.try_reserve_exact(output_bytes as usize)
        .map_err(|_| AudioError::AllocationFailed)?;
    let mut normalizer = Normalizer::new(&mut wav, options.target_sample_rate_hz, source)?;
    decode(&mut normalizer)?;
    let metadata = normalizer.finish(source)?;
    if wav.len() as u64 != output_bytes || metadata.output_frames != output_frames {
        return Err(AudioError::InvalidAudio);
    }
    Ok(PreparedAudio { wav, metadata })
}

#[derive(Clone, Copy)]
struct Source {
    format: AudioFormat,
    rate: u32,
    channels: u16,
    frames: u64,
}

// Area-weighted resampling with integer phase; the remaining fraction at EOF
// is normalized by its actual weight rather than padded with zeros.
struct Normalizer<'a> {
    writer: hound::WavWriter<Cursor<&'a mut Vec<u8>>>,
    source_rate: u32,
    target_rate: u32,
    covered: u32,
    sum: f64,
    remaining_frames: u64,
    output_frames: u64,
}

impl<'a> Normalizer<'a> {
    fn new(wav: &'a mut Vec<u8>, target_rate: u32, source: Source) -> Result<Self, AudioError> {
        let writer = hound::WavWriter::new(
            Cursor::new(wav),
            hound::WavSpec {
                channels: 1,
                sample_rate: target_rate,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .map_err(|_| AudioError::InvalidAudio)?;
        Ok(Self {
            writer,
            source_rate: source.rate,
            target_rate,
            covered: 0,
            sum: 0.0,
            remaining_frames: source.frames,
            output_frames: 0,
        })
    }

    fn push(&mut self, sample: f64) -> Result<(), AudioError> {
        if !sample.is_finite() {
            return Err(AudioError::InvalidAudio);
        }
        self.remaining_frames = self
            .remaining_frames
            .checked_sub(1)
            .ok_or(AudioError::InvalidAudio)?;
        let mut remaining = self.target_rate;
        while remaining > 0 {
            let weight = remaining.min(self.source_rate - self.covered);
            self.sum += sample * f64::from(weight);
            self.covered += weight;
            remaining -= weight;
            if self.covered == self.source_rate {
                self.emit()?;
            }
        }
        Ok(())
    }

    fn emit(&mut self) -> Result<(), AudioError> {
        let pcm = (self.sum / f64::from(self.covered) * 32_768.0)
            .round()
            .clamp(-32_768.0, 32_767.0) as i16;
        self.writer
            .write_sample(pcm)
            .map_err(|_| AudioError::InvalidAudio)?;
        self.output_frames += 1;
        self.sum = 0.0;
        self.covered = 0;
        Ok(())
    }

    fn finish(mut self, source: Source) -> Result<AudioMetadata, AudioError> {
        if self.remaining_frames != 0 {
            return Err(AudioError::InvalidAudio);
        }
        if self.covered != 0 {
            self.emit()?;
        }
        self.writer
            .finalize()
            .map_err(|_| AudioError::InvalidAudio)?;
        Ok(AudioMetadata {
            source_format: source.format,
            source_sample_rate_hz: source.rate,
            source_channels: source.channels,
            source_frames: source.frames,
            source_duration: duration(source.frames, source.rate),
            output_sample_rate_hz: self.target_rate,
            output_frames: self.output_frames,
            output_duration: duration(self.output_frames, self.target_rate),
        })
    }
}

fn duration(frames: u64, rate: u32) -> Duration {
    let rate = u64::from(rate);
    Duration::new(
        frames / rate,
        ((frames % rate) * 1_000_000_000 / rate) as u32,
    )
}
