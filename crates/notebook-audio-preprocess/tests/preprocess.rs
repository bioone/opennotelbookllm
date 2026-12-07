use std::io::Cursor;
use std::time::Duration;

use notebook_audio_preprocess::{
    AudioError, AudioFormat, AudioLimit, PreprocessOptions, preprocess,
};

fn wav_pcm16(rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    wav_samples(
        hound::WavSpec {
            channels,
            sample_rate: rate,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
        samples,
    )
}

fn wav_samples<S: hound::Sample + Copy>(spec: hound::WavSpec, samples: &[S]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut writer = hound::WavWriter::new(Cursor::new(&mut bytes), spec).unwrap();
    for &sample in samples {
        writer.write_sample(sample).unwrap();
    }
    writer.finalize().unwrap();
    bytes
}

fn normalized_samples(bytes: &[u8], expected_rate: u32) -> Vec<i16> {
    let mut wav = hound::WavReader::new(Cursor::new(bytes)).unwrap();
    assert_eq!(wav.spec().sample_rate, expected_rate);
    assert_eq!(wav.spec().channels, 1);
    assert_eq!(wav.spec().bits_per_sample, 16);
    assert_eq!(wav.spec().sample_format, hound::SampleFormat::Int);
    wav.samples().collect::<hound::Result<_>>().unwrap()
}

#[test]
fn normalizes_stereo_wav_to_mono_at_the_default_rate() {
    // Two 48 kHz windows; each needs all three frames from both channels.
    let wav = wav_pcm16(
        48_000,
        2,
        &[12_000, 0, 0, 0, 0, 0, -3_000, -9_000, 0, 0, 0, 0],
    );
    let result = preprocess(&wav, PreprocessOptions::default()).unwrap();
    assert_eq!(normalized_samples(&result.wav, 16_000), [2_000, -2_000]);
    assert_eq!(result.metadata.source_format, AudioFormat::Wav);
    assert_eq!(result.metadata.source_sample_rate_hz, 48_000);
    assert_eq!(result.metadata.source_channels, 2);
    assert_eq!(result.metadata.source_frames, 6);
    assert_eq!(result.metadata.source_duration, Duration::from_micros(125));
    assert_eq!(result.metadata.output_sample_rate_hz, 16_000);
    assert_eq!(result.metadata.output_frames, 2);
    assert_eq!(result.metadata.output_duration, Duration::from_micros(125));
}

#[test]
fn input_byte_limit_includes_the_file_header() {
    let wav = wav_pcm16(16_000, 1, &[i16::MIN, 0, i16::MAX]);
    let accepted = PreprocessOptions {
        max_input_bytes: wav.len(),
        ..PreprocessOptions::default()
    };
    let result = preprocess(&wav, accepted).unwrap();
    assert_eq!(
        normalized_samples(&result.wav, 16_000),
        [i16::MIN, 0, i16::MAX]
    );
    assert_eq!(result.metadata.source_channels, 1);
    assert_eq!(result.metadata.source_frames, 3);

    let rejected = PreprocessOptions {
        max_input_bytes: wav.len() - 1,
        ..accepted
    };
    assert_eq!(
        preprocess(&wav, rejected).unwrap_err(),
        AudioError::LimitExceeded(AudioLimit::InputBytes)
    );
}

const MONO_VBR: &[u8] = include_bytes!("fixtures/mono-vbr.mp3");
const STEREO_CBR: &[u8] = include_bytes!("fixtures/stereo-cbr.mp3");
const MONO_BARE: &[u8] = include_bytes!("fixtures/mono-bare.mp3");

#[test]
fn mp3_uses_playable_frames_after_encoder_delay_and_padding() {
    // The original 200 ms tones are shorter than the padded coded frames.
    for (mp3, rate, channels, frames) in
        [(MONO_VBR, 22_050, 1, 4_410), (STEREO_CBR, 44_100, 2, 8_820)]
    {
        let result = preprocess(mp3, PreprocessOptions::default()).unwrap();
        let pcm = normalized_samples(&result.wav, 16_000);
        assert_eq!(pcm.len(), 3_200);
        assert!(pcm.iter().any(|&sample| sample > 1_000));
        assert!(pcm.iter().any(|&sample| sample < -1_000));
        assert_eq!(result.metadata.source_format, AudioFormat::Mp3);
        assert_eq!(result.metadata.source_sample_rate_hz, rate);
        assert_eq!(result.metadata.source_channels, channels);
        assert_eq!(result.metadata.source_frames, frames);
        assert_eq!(result.metadata.output_frames, 3_200);
        assert_eq!(result.metadata.source_duration, Duration::from_millis(200));
        assert_eq!(result.metadata.output_duration, Duration::from_millis(200));
    }
}

#[test]
fn mp3_rejects_truncated_or_discontinuous_audio_instead_of_resyncing() {
    let options = PreprocessOptions::default();
    let mut invalid_boundary = MONO_BARE.to_vec();
    invalid_boundary[288] = 0; // Third exact MPEG frame start.
    let mut invalid_id3 = MONO_VBR.to_vec();
    invalid_id3[6] = 0x80; // ID3v2 length bytes must be synchsafe.
    for (name, input) in [
        (
            "truncated final MPEG frame",
            &MONO_BARE[..MONO_BARE.len() - 1],
        ),
        (
            "entire final MPEG frame missing despite Info count",
            &STEREO_CBR[..2865],
        ),
        ("corrupt middle frame header", &invalid_boundary),
        ("corrupt ID3 size", &invalid_id3),
    ] {
        assert_eq!(
            preprocess(input, options).expect_err(name),
            AudioError::InvalidAudio,
            "{name}"
        );
    }
}

#[test]
fn bare_mp3_uses_complete_decoded_frames_without_claiming_gapless_timing() {
    let mut mp3 = MONO_BARE.to_vec();
    let mut id3v1 = [0; 128];
    id3v1[..3].copy_from_slice(b"TAG");
    mp3.extend_from_slice(&id3v1);
    let result = preprocess(&mp3, PreprocessOptions::default()).unwrap();
    assert_eq!(result.metadata.source_sample_rate_hz, 8_000);
    assert_eq!(result.metadata.source_channels, 1);
    assert_eq!(result.metadata.source_frames, 2_880);
    assert_eq!(result.metadata.source_duration, Duration::from_millis(360));
    assert_eq!(normalized_samples(&result.wav, 16_000).len(), 5_760);
}

#[test]
fn decoded_source_duration_cap_is_exact_for_both_formats() {
    let wav = wav_pcm16(16_000, 1, &[0; 3_200]);
    let exact = PreprocessOptions {
        max_duration: Duration::from_millis(200),
        ..PreprocessOptions::default()
    };
    let too_short = PreprocessOptions {
        max_duration: exact.max_duration - Duration::from_nanos(1),
        ..exact
    };
    for input in [wav.as_slice(), MONO_VBR] {
        assert_eq!(
            preprocess(input, exact).unwrap().metadata.source_duration,
            exact.max_duration
        );
        assert_eq!(
            preprocess(input, too_short).err(),
            Some(AudioError::LimitExceeded(AudioLimit::SourceDuration))
        );
    }
}

#[test]
fn output_byte_cap_includes_header_and_the_final_partial_resample_window() {
    let wav = wav_pcm16(12_000, 1, &[6_000, -3_000]);
    let exact = PreprocessOptions {
        max_output_bytes: 50,
        ..PreprocessOptions::default()
    };
    let result = preprocess(&wav, exact).unwrap();
    assert_eq!(result.wav.len(), 50);
    assert_eq!(normalized_samples(&result.wav, 16_000), [6_000, 0, -3_000]);
    assert_eq!(
        result.metadata.source_duration,
        Duration::from_nanos(166_666)
    );
    assert_eq!(
        result.metadata.output_duration,
        Duration::from_nanos(187_500)
    );
    let too_small = PreprocessOptions {
        max_output_bytes: 49,
        ..exact
    };
    assert_eq!(
        preprocess(&wav, too_small).err(),
        Some(AudioError::LimitExceeded(AudioLimit::OutputBytes))
    );
    let mp3_limit = PreprocessOptions {
        max_output_bytes: 6_443,
        ..exact
    };
    assert_eq!(
        preprocess(MONO_VBR, mp3_limit).err(),
        Some(AudioError::LimitExceeded(AudioLimit::OutputBytes))
    );
}

#[test]
fn only_documented_sample_rates_are_accepted() {
    for (source_rate, target_rate) in [(8_000, 48_000), (192_000, 8_000)] {
        let wav = wav_pcm16(source_rate, 1, &[1]);
        let options = PreprocessOptions {
            target_sample_rate_hz: target_rate,
            ..PreprocessOptions::default()
        };
        let result = preprocess(&wav, options).unwrap();
        assert_eq!(result.metadata.source_sample_rate_hz, source_rate);
        assert_eq!(result.metadata.output_sample_rate_hz, target_rate);
        assert!(
            normalized_samples(&result.wav, target_rate)
                .iter()
                .all(|&sample| sample == 1)
        );
    }
    let wav = wav_pcm16(16_000, 1, &[1]);
    for target_sample_rate_hz in [0, 7_999, 48_001, u32::MAX] {
        let options = PreprocessOptions {
            target_sample_rate_hz,
            ..PreprocessOptions::default()
        };
        assert_eq!(
            preprocess(&wav, options).err(),
            Some(AudioError::InvalidTargetRate)
        );
    }
    for source_rate in [0, 7_999, 192_001] {
        let mut wav = wav_pcm16(source_rate.max(1), 1, &[1]);
        if source_rate == 0 {
            wav[24..32].fill(0); // Sample rate and byte rate; the writer cannot emit zero.
        }
        assert_eq!(
            preprocess(&wav, PreprocessOptions::default()).err(),
            Some(AudioError::UnsupportedSourceRate)
        );
    }
}

fn fix_riff_size(wav: &mut [u8]) {
    let len = (wav.len() - 8) as u32;
    wav[4..8].copy_from_slice(&len.to_le_bytes());
}

#[test]
fn wav_rejects_inconsistent_riff_and_incomplete_pcm_frames() {
    let wav = wav_pcm16(16_000, 2, &[1, 2, 3, 4]);
    let mut wrong_riff_size = wav.clone();
    wrong_riff_size[4..8].copy_from_slice(&4_u32.to_le_bytes());
    let mut partial = wav[..wav.len() - 2].to_vec();
    fix_riff_size(&mut partial);
    let mut fractional_frame = partial.clone();
    fractional_frame[40..44].copy_from_slice(&6_u32.to_le_bytes());
    let mut trailing_chunk = wav.clone();
    trailing_chunk.extend_from_slice(b"LIST\x10\0\0\0");
    fix_riff_size(&mut trailing_chunk);
    for (name, input) in [
        ("RIFF length", wrong_riff_size),
        ("partial data", partial),
        ("fractional stereo frame", fractional_frame),
        ("truncated trailing chunk", trailing_chunk),
    ] {
        assert_eq!(
            preprocess(&input, PreprocessOptions::default()).err(),
            Some(AudioError::InvalidAudio),
            "{name}"
        );
    }
}

#[test]
fn wav_skips_padded_ancillary_chunks_by_their_envelope() {
    let mut wav = wav_pcm16(16_000, 1, &[1234]);
    wav.splice(12..12, *b"JUNK\x01\0\0\0\x42\0");
    fix_riff_size(&mut wav);
    let result = preprocess(&wav, PreprocessOptions::default()).unwrap();
    assert_eq!(normalized_samples(&result.wav, 16_000), [1234]);
}

#[test]
fn wav_integer_pcm_uses_the_container_scale() {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 8,
        sample_format: hound::SampleFormat::Int,
    };
    let pcm8 = wav_samples(spec, &[-128_i8, -64, 64, 127]);
    let pcm24 = wav_samples(
        hound::WavSpec {
            bits_per_sample: 24,
            ..spec
        },
        &[-8_388_608_i32, -4_194_304, 4_194_304, 8_388_607],
    );
    let pcm32 = wav_samples(
        hound::WavSpec {
            bits_per_sample: 32,
            ..spec
        },
        &[i32::MIN, -1_073_741_824, 1_073_741_824, i32::MAX],
    );
    let mut padded24 = pcm32.clone();
    padded24[38..40].copy_from_slice(&24_u16.to_le_bytes()); // Extensible format: valid bits.
    padded24[80] = 0; // Clear the least-significant byte of the final sample.
    for (wav, max) in [
        (pcm8, 32_512),
        (pcm24, i16::MAX),
        (pcm32, i16::MAX),
        (padded24, i16::MAX),
    ] {
        let result = preprocess(&wav, PreprocessOptions::default()).unwrap();
        assert_eq!(
            normalized_samples(&result.wav, 16_000),
            [i16::MIN, -16_384, 16_384, max]
        );
    }
}

#[test]
fn wav_float32_saturates_finite_values() {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let extensible = wav_samples(spec, &[-2.0_f32, -0.25, 0.25, 2.0]);
    let mut classic = extensible.clone();
    classic[16..20].copy_from_slice(&18_u32.to_le_bytes());
    classic[20..22].copy_from_slice(&3_u16.to_le_bytes());
    classic[36..38].fill(0);
    classic.drain(38..60);
    fix_riff_size(&mut classic);
    for wav in [extensible, classic] {
        let result = preprocess(&wav, PreprocessOptions::default()).unwrap();
        assert_eq!(
            normalized_samples(&result.wav, 16_000),
            [i16::MIN, -8192, 8192, i16::MAX]
        );
    }
}

#[test]
fn wav_float32_rejects_nonfinite_samples() {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    for sample in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let wav = wav_samples(spec, &[sample]);
        assert_eq!(
            preprocess(&wav, PreprocessOptions::default()).err(),
            Some(AudioError::InvalidAudio)
        );
    }
}

#[test]
fn wav_requires_playable_audio_in_a_supported_channel_layout() {
    let options = PreprocessOptions::default();
    let empty = wav_pcm16(16_000, 1, &[]);
    assert_eq!(
        preprocess(&empty, options).err(),
        Some(AudioError::EmptyAudio)
    );
    let surround = wav_pcm16(16_000, 3, &[100, -100, 50]);
    assert_eq!(
        preprocess(&surround, options).err(),
        Some(AudioError::UnsupportedChannelCount)
    );
}

#[test]
fn unsupported_container_and_wav_encoding_have_distinct_errors() {
    let options = PreprocessOptions::default();
    assert_eq!(
        preprocess(b"\0\0\0\x18ftypM4A ", options).err(),
        Some(AudioError::UnsupportedFormat)
    );
    let mut wav = wav_pcm16(16_000, 1, &[0]);
    wav[20..22].copy_from_slice(&6_u16.to_le_bytes()); // Not PCM: A-law format tag.
    assert_eq!(
        preprocess(&wav, options).err(),
        Some(AudioError::UnsupportedEncoding)
    );
}

#[test]
fn caller_cannot_raise_the_hard_duration_or_output_ceiling() {
    // One bare fixture decodes to 360 ms; 5,001 repetitions exceed 30 min.
    let long_mp3 = MONO_BARE.repeat(5_001);
    let wide_options = PreprocessOptions {
        max_duration: Duration::MAX,
        max_output_bytes: usize::MAX,
        ..Default::default()
    };
    assert_eq!(
        preprocess(&long_mp3, wide_options).err(),
        Some(AudioError::LimitExceeded(AudioLimit::SourceDuration))
    );
    // At 48 kHz the projected PCM payload exceeds 64 MiB well before 30 min.
    let high_rate = PreprocessOptions {
        target_sample_rate_hz: 48_000,
        ..wide_options
    };
    let mp3 = &long_mp3[..MONO_BARE.len() * 2_000];
    assert_eq!(
        preprocess(mp3, high_rate).err(),
        Some(AudioError::LimitExceeded(AudioLimit::OutputBytes))
    );
}
