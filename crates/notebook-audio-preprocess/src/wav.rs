use crate::{AudioError, AudioFormat, PreparedAudio, PreprocessOptions, Source, normalize};

pub(super) fn decode(
    input: &[u8],
    options: PreprocessOptions,
) -> Result<PreparedAudio, AudioError> {
    let (fmt, data) = wave_chunks(input)?;
    let channels = le_u16(fmt, 2);
    let rate = le_u32(fmt, 4);
    let block = le_u16(fmt, 12);
    let encoding = Encoding::parse(fmt)?;
    if channels == 0
        || usize::from(channels) * encoding.bytes() != usize::from(block)
        || rate.checked_mul(u32::from(block)) != Some(le_u32(fmt, 8))
        || !data.len().is_multiple_of(usize::from(block))
    {
        return Err(AudioError::InvalidAudio);
    }
    let source = Source {
        format: AudioFormat::Wav,
        rate,
        channels,
        frames: (data.len() / usize::from(block)) as u64,
    };
    normalize(source, options, |normalizer| {
        for frame in data.chunks_exact(usize::from(block)) {
            let sum: f64 = frame
                .chunks_exact(encoding.bytes())
                .map(|b| encoding.sample(b))
                .sum();
            normalizer.push(sum / f64::from(channels))?;
        }
        Ok(())
    })
}

// Borrow the real fmt and data payloads. RIFF size, every chunk length and
// the odd-length alignment byte must fit the supplied file, even after data.
pub(super) fn wave_chunks(input: &[u8]) -> Result<(&[u8], &[u8]), AudioError> {
    if le_u32(input, 4) as usize != input.len() - 8 {
        return Err(AudioError::InvalidAudio);
    }
    let mut chunks = &input[12..];
    let (mut fmt, mut data) = (None, None);
    while !chunks.is_empty() {
        let header = chunks.get(..8).ok_or(AudioError::InvalidAudio)?;
        let len = le_u32(header, 4) as usize;
        let payload = &chunks[8..];
        let (body, rest) = payload
            .split_at_checked(len)
            .ok_or(AudioError::InvalidAudio)?;
        chunks = rest.get((len & 1)..).ok_or(AudioError::InvalidAudio)?;
        match &header[..4] {
            b"fmt " if fmt.is_none() && len >= 16 => fmt = Some(body),
            b"data" if fmt.is_some() && data.is_none() => data = Some(body),
            b"fmt " | b"data" => return Err(AudioError::InvalidAudio),
            _ => (),
        }
    }
    fmt.zip(data).ok_or(AudioError::InvalidAudio)
}

#[derive(Clone, Copy)]
enum Encoding {
    Pcm { bytes: usize, valid_bits: u16 },
    Float32,
}

impl Encoding {
    fn parse(fmt: &[u8]) -> Result<Self, AudioError> {
        // Final 14 bytes of the PCM/IEEE-float WAVEFORMATEXTENSIBLE GUID.
        const SUBFORMAT_SUFFIX: [u8; 14] =
            [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
        let bits = le_u16(fmt, 14);
        let mut tag = le_u16(fmt, 0);
        let mut valid_bits = bits;
        let extension_len = match fmt.len() {
            16 => 0,
            17 => return Err(AudioError::InvalidAudio),
            _ => usize::from(le_u16(fmt, 16)),
        };
        if extension_len > fmt.len().saturating_sub(18) {
            return Err(AudioError::InvalidAudio);
        }
        if tag == 0xfffe {
            if extension_len < 22 {
                return Err(AudioError::InvalidAudio);
            }
            if fmt[26..40] != SUBFORMAT_SUFFIX {
                return Err(AudioError::UnsupportedEncoding);
            }
            tag = le_u16(fmt, 24);
            valid_bits = le_u16(fmt, 18);
            if valid_bits == 0 || valid_bits > bits {
                return Err(AudioError::InvalidAudio);
            }
        }
        match (tag, bits) {
            (1, 8 | 16 | 24 | 32) => Ok(Self::Pcm {
                bytes: usize::from(bits / 8),
                valid_bits,
            }),
            (3, 32) if valid_bits == 32 => Ok(Self::Float32),
            _ => Err(AudioError::UnsupportedEncoding),
        }
    }

    fn bytes(self) -> usize {
        match self {
            Self::Pcm { bytes, .. } => bytes,
            Self::Float32 => 4,
        }
    }

    fn sample(self, bytes: &[u8]) -> f64 {
        match self {
            Self::Pcm { valid_bits, .. } => {
                // Align the signed value at the top of i32; 8-bit PCM is unsigned.
                let word = match *bytes {
                    [a] => i32::from_le_bytes([0, 0, 0, a ^ 0x80]),
                    [a, b] => i32::from_le_bytes([0, 0, a, b]),
                    [a, b, c] => i32::from_le_bytes([0, a, b, c]),
                    [a, b, c, d] => i32::from_le_bytes([a, b, c, d]),
                    _ => unreachable!("sample width comes from validated encoding"),
                };
                let padding = 32 - valid_bits;
                f64::from((word >> padding) << padding) / 2_147_483_648.0
            }
            Self::Float32 => f64::from(f32::from_bits(le_u32(bytes, 0))),
        }
    }
}

fn le_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn le_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}
