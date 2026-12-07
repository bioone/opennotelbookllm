# Notebook audio preprocessing (W18)

This standalone Rust crate converts a bounded byte slice containing WAV or MP3
into a mono signed 16-bit little-endian PCM WAV. It makes no filesystem,
network, process or provider calls. The desktop job handing it a local file
must enforce the input limit **while reading**, not after an unbounded `read`.

```rust
use notebook_audio_preprocess::{AudioError, AudioMetadata, PreprocessOptions, preprocess};

fn prepare_for_stt(file_bytes: &[u8]) -> Result<(Vec<u8>, AudioMetadata), AudioError> {
    let opts = PreprocessOptions { target_sample_rate_hz: 16_000, ..Default::default() };
    let prepared = preprocess(file_bytes, opts)?;
    Ok((prepared.wav, prepared.metadata))
}
# assert!(matches!(prepare_for_stt(&[]), Err(AudioError::EmptyAudio)));
```

## Contract

| Input or bound | Supported |
| --- | --- |
| RIFF/WAVE (little-endian) | Mono/stereo, PCM with 8/16/24/32-bit containers or IEEE float32; classic and `WAVE_FORMAT_EXTENSIBLE`. One `fmt ` and one contiguous `data` chunk. Ancillary chunk payloads are skipped using their declared size and padding. |
| MP3 | Mono/stereo, MPEG-1/2/2.5 Layer III with normal bitrate indices. Optional leading ID3v2.2–2.4 and trailing ID3v1 are skipped; no tag contents are read into output. |
| Sample rates | Source from 8,000 to 192,000 Hz (MP3 uses the standard MPEG rates); target from 8,000 to 48,000 Hz; default target 16,000 Hz. Endpoints are inclusive. |
| Input bytes | At most 100 MiB, including headers and tags. |
| Source duration | At most 30 minutes of playable audio. This is not a wall-clock timeout or a limit on downstream transcription. |
| Output bytes | At most 64 MiB, including the 44-byte RIFF/WAVE header; higher target rates can hit this before the duration ceiling. |

Caller-supplied limits can lower but not raise the hard ceilings. Frame counts
and bounds are checked before PCM allocation/decoding; the normalizer consumes
frames incrementally and holds only the result and a small amount of working
state. Over-limit and malformed input return a typed error, never a partial WAV.
WAV count comes from complete PCM frames; MP3 count is checked against the
physical packet chain and any explicit frame count recognized by the demuxer.
Supported gapless delay/padding is removed. Without gapless data, all decoded
PCM frames count: there is no reliable estimate of the original recording's
encoder delay or padding. Without a declared frame count, removing a whole
valid MP3 frame may leave no detectable inconsistency. This is not a checksum
or repair tool for arbitrary payload corruption. Free-format MP3, extra MP3
trailing data outside an ID3v1 tag, RF64, compressed WAV, M4A/AAC and video
containers are out of scope.

Stereo channels are averaged equally. Resampling uses a small area/box filter,
not a high-quality bandlimited audio converter. The final fractional window
uses only real samples, producing `ceil(source_frames * target_rate / source_rate)`
output frames. Both frame counts and rates are returned so callers can recover
exact rational durations; the `Duration` fields truncate to nanoseconds. The
output duration can be longer than the source by less than one output frame.

## Parity evidence and verification

Pinned upstream `ef2ef536f0a22af363c03429333af699f0e643ca` lists WAV and MP3
(alongside M4A/AAC and video) in `docs/3-USER-GUIDE/adding-sources.md`.
`open_notebook/graphs/source.py` delegates extraction to content-core and
`docs/5-CONFIGURATION/local-stt.md` documents the selected STT model. This crate
implements only the local WAV/MP3 preparation subset. It is not an upstream
waveform-equivalence claim and does not transcribe, upload, segment or integrate
with the desktop job. P18 owns that integration.

From this crate directory on Windows:

```sh
cargo fmt --all -- --check
cargo clippy --locked -j 2 --all-targets -- -D warnings
cargo test --locked -j 2
```

The WAV tests generate real RIFF files in memory and decode the output with
Hound. [MP3 fixture provenance](tests/fixtures/README.md) describes the generated
inputs and independent frame-count checks. FFmpeg is not required by the crate
or its tests. Implementation dependencies: Hound (Apache-2.0),
Symphonia MP3/Core (MPL-2.0); exact versions are in the standalone `Cargo.lock`.
