use symphonia_bundle_mp3::{MpaDecoder, MpaReader};
use symphonia_core::{
    audio::{Audio, GenericAudioBufferRef},
    codecs::{
        CodecParameters,
        audio::{AudioDecoder, AudioDecoderOptions},
    },
    formats::{FormatOptions, FormatReader},
    io::{MediaSourceStream, ReadOnlySource},
};

use crate::{AudioError, AudioFormat, PreparedAudio, PreprocessOptions, Source, normalize};

pub(super) fn decode(
    input: &[u8],
    options: PreprocessOptions,
) -> Result<PreparedAudio, AudioError> {
    let (audio_bytes, first, packets) = scan(input)?;
    // A non-seekable source disables Symphonia's bitrate-based frame estimate:
    // num_frames is then present only for an explicit first-frame index.
    let stream = MediaSourceStream::new(
        Box::new(ReadOnlySource::new(audio_bytes)),
        Default::default(),
    );
    let mut reader = MpaReader::try_new(stream, FormatOptions::default())
        .map_err(|_| AudioError::InvalidAudio)?;
    let track = reader.tracks().first().ok_or(AudioError::InvalidAudio)?;
    let Some(CodecParameters::Audio(params)) = track.codec_params.as_ref() else {
        return Err(AudioError::InvalidAudio);
    };
    let trim = u64::from(track.delay.unwrap_or(0)) + u64::from(track.padding.unwrap_or(0));
    let audio_packets = packets - u64::from(track.num_frames.is_some());
    let expected_frames = (audio_packets * first.samples)
        .checked_sub(trim)
        .ok_or(AudioError::InvalidAudio)?;
    if track
        .num_frames
        .is_some_and(|declared| declared != expected_frames)
        || (track.num_frames.is_none() && trim != 0)
    {
        return Err(AudioError::InvalidAudio);
    }
    let mut decoder = MpaDecoder::try_new(params, &AudioDecoderOptions::default())
        .map_err(|_| AudioError::InvalidAudio)?;
    let source = Source {
        format: AudioFormat::Mp3,
        rate: first.rate,
        channels: first.channels,
        frames: expected_frames,
    };
    normalize(source, options, |normalizer| {
        for _ in 0..audio_packets {
            let packet = reader
                .next_packet()
                .map_err(|_| AudioError::InvalidAudio)?
                .ok_or(AudioError::InvalidAudio)?;
            let GenericAudioBufferRef::F32(audio) = decoder
                .decode(&packet)
                .map_err(|_| AudioError::InvalidAudio)?
            else {
                return Err(AudioError::InvalidAudio);
            };
            let left = audio.plane(0).ok_or(AudioError::InvalidAudio)?;
            if source.channels == 2 {
                let right = audio.plane(1).ok_or(AudioError::InvalidAudio)?;
                for (&a, &b) in left.iter().zip(right) {
                    normalizer.push((f64::from(a) + f64::from(b)) * 0.5)?;
                }
            } else {
                for &sample in left {
                    normalizer.push(f64::from(sample))?;
                }
            }
        }
        if reader
            .next_packet()
            .map_err(|_| AudioError::InvalidAudio)?
            .is_some()
        {
            return Err(AudioError::InvalidAudio);
        }
        Ok(())
    })
}

// Symphonia is deliberately tolerant of lost sync and an incomplete final
// frame. Walk the real Layer III boundaries first instead of accepting a
// shortened recording. This parses no tag bodies or audio payloads.
fn scan(input: &[u8]) -> Result<(&[u8], Header, u64), AudioError> {
    let input = skip_id3v2(input)?;
    let first = Header::parse(input)?;
    let mut rest = input;
    let mut packets = 0;
    while !rest.is_empty() && !(rest.len() == 128 && rest.starts_with(b"TAG")) {
        let header = Header::parse(rest)?;
        if (header.rate, header.channels) != (first.rate, first.channels) {
            return Err(AudioError::InvalidAudio);
        }
        rest = rest.get(header.bytes..).ok_or(AudioError::InvalidAudio)?;
        packets += 1;
    }
    Ok((&input[..input.len() - rest.len()], first, packets))
}

fn skip_id3v2(input: &[u8]) -> Result<&[u8], AudioError> {
    if !input.starts_with(b"ID3") {
        return Ok(input);
    }
    let header = input.get(..10).ok_or(AudioError::InvalidAudio)?;
    let major = header[3];
    if !matches!(major, 2..=4) || header[4] == 0xff || header[6..].iter().any(|&b| b >= 128) {
        return Err(AudioError::InvalidAudio);
    }
    let size = header[6..]
        .iter()
        .fold(0_usize, |n, &b| (n << 7) | usize::from(b));
    let body_end = 10 + size;
    let mut end = body_end;
    if major == 4 && header[5] & 0x10 != 0 {
        end += 10;
        let footer = input.get(body_end..end).ok_or(AudioError::InvalidAudio)?;
        if !footer.starts_with(b"3DI") || footer[3..] != header[3..] {
            return Err(AudioError::InvalidAudio);
        }
    }
    input.get(end..).ok_or(AudioError::InvalidAudio)
}

struct Header {
    rate: u32,
    channels: u16,
    samples: u64,
    bytes: usize,
}

impl Header {
    fn parse(input: &[u8]) -> Result<Self, AudioError> {
        const MPEG1_KBPS: [u32; 15] = [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ];
        const MPEG2_KBPS: [u32; 15] =
            [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
        let &[sync, flags, indices, mode, ..] = input else {
            return Err(AudioError::InvalidAudio);
        };
        if sync != 0xff || flags & 0xe6 != 0xe2 || mode & 3 == 2 {
            return Err(AudioError::InvalidAudio);
        }
        let version = (flags >> 3) & 3;
        let divisor = match version {
            3 => 1, // MPEG-1
            2 => 2, // MPEG-2
            0 => 4, // MPEG-2.5
            _ => return Err(AudioError::InvalidAudio),
        };
        let rate = [44_100, 48_000, 32_000]
            .get(usize::from((indices >> 2) & 3))
            .ok_or(AudioError::InvalidAudio)?
            / divisor;
        let bitrates = if version == 3 { MPEG1_KBPS } else { MPEG2_KBPS };
        let kbps = *bitrates
            .get(usize::from(indices >> 4))
            .ok_or(AudioError::InvalidAudio)?;
        if kbps == 0 {
            // Free-format MP3 does not have a table-derived packet size.
            return Err(AudioError::InvalidAudio);
        }
        let samples = if version == 3 { 1152 } else { 576 };
        let bytes = (samples / 8) * kbps * 1000 / rate + u32::from((indices >> 1) & 1);
        Ok(Self {
            rate,
            channels: if mode >> 6 == 3 { 1 } else { 2 },
            samples: samples.into(),
            bytes: bytes as usize,
        })
    }
}
