use notebook_subtitles::{Cue, Format, parse};

#[test]
fn webvtt_import_preserves_timed_unicode_text() {
    let subtitles = parse(include_bytes!("fixtures/basic.vtt")).unwrap();
    assert_eq!(subtitles.format, Format::WebVtt);
    assert_eq!(
        subtitles.cues,
        [
            Cue {
                start_ms: 1_020,
                end_ms: 3_400,
                text: "你好，世界！\nBonjour à tous.".into(),
            },
            Cue {
                start_ms: 3_400,
                end_ms: 6_007,
                text: "次の字幕。".into(),
            },
        ]
    );
    assert_eq!(subtitles.text, "你好，世界！\nBonjour à tous.\n次の字幕。");
}

#[test]
fn srt_import_accepts_utf8_bom_and_windows_line_endings() {
    let fixture = include_str!("fixtures/basic.srt").replace("\r\n", "\n");
    let bytes = format!("\u{feff}{}", fixture.replace('\n', "\r\n"));
    let subtitles = parse(bytes.as_bytes()).unwrap();
    assert_eq!(subtitles.cues.len(), 2);
    assert_eq!(subtitles.cues[0].start_ms, 62_003);
    assert_eq!(subtitles.cues[0].end_ms, 64_567);
    assert_eq!(subtitles.cues[1].start_ms, 3_723_004);
    assert_eq!(subtitles.cues[1].end_ms, 3_725_006);
    assert_eq!(
        subtitles.text,
        "مرحبًا بالعالم\n中文与 emoji 🌍\nFin de l’été."
    );
}

#[test]
fn webvtt_import_extracts_readable_cue_payload() {
    let subtitles = parse(include_bytes!("fixtures/styled.vtt")).unwrap();
    assert_eq!(subtitles.cues.len(), 2);
    assert_eq!(subtitles.cues[0].start_ms, 1_000);
    assert_eq!(subtitles.cues[0].end_ms, 3_500);
    assert_eq!(
        subtitles.text,
        "你好 & 東京\n5 < 7 > 4\u{a0}kg \u{200e}✦\nKeep literal <b>, &unknown; and <3."
    );
}

#[test]
fn srt_import_cleans_common_markup_without_erasing_literal_text() {
    let subtitles = parse(include_bytes!("fixtures/styled.srt")).unwrap();
    assert_eq!(subtitles.format, Format::Srt);
    assert_eq!(subtitles.cues[0].start_ms, 3_010);
    assert_eq!(
        subtitles.text,
        "Линия & línea\nemoji 🙂 é \"say\"\n5 < 7 > 4; {save}; &lt;i&gt;; <custom> stays."
    );
}

#[test]
fn captions_fold_rolling_repeats_without_erasing_later_speech() {
    let subtitles = parse(include_bytes!("fixtures/rolling.vtt")).unwrap();
    let timed_cues: Vec<_> = subtitles
        .cues
        .iter()
        .map(|cue| (cue.start_ms, cue.end_ms, cue.text.as_str()))
        .collect();
    assert_eq!(
        timed_cues,
        [
            (0, 2_000, "A\nB\nC"),
            (2_000, 4_000, "B\nC\nD"),
            (3_000, 5_000, "B\nC\nD"),
            (6_000, 7_000, "B\nC\nD"),
            (7_000, 8_000, "B\nC\nD"),
        ]
    );
    assert_eq!(subtitles.text, "A\nB\nC\nD\nB\nC\nD");
}

#[test]
fn webvtt_accepts_bom_and_mixed_physical_line_endings() {
    let input = "\u{feff}WEBVTT\r\r\n00:00.001 --> 00:02.100\rÉté\r\n雪";
    let subtitles = parse(input.as_bytes()).unwrap();
    assert_eq!(subtitles.format, Format::WebVtt);
    assert_eq!(subtitles.cues[0].start_ms, 1);
    assert_eq!(subtitles.text, "Été\n雪");
}

#[test]
fn corrupt_encodings_and_embedded_controls_never_produce_a_transcript() {
    use notebook_subtitles::ParseError;

    for input in [b"WEBVTT\n\n\xff".as_slice(), b"\xff\xfe1\x00".as_slice()] {
        assert_eq!(parse(input), Err(ParseError::InvalidEncoding));
    }
    for control in ['\0', '\u{1b}', '\u{85}'] {
        let input = format!("1\n00:00:01,000 --> 00:00:02,000\nvalid{control}text");
        assert!(parse(input.as_bytes()).is_err());
    }
}

#[test]
fn malformed_blocks_do_not_swallow_following_cues() {
    use notebook_subtitles::ParseError::InvalidCue;

    for (input, line) in [
        (
            "WEBVTT\n00:00.000 --> 00:01.000\nMissing header separator",
            2,
        ),
        (
            "WEBVTT\n\nNOTE\n00:00.000 --> 00:01.000\nMissing note separator",
            4,
        ),
        (
            "WEBVTT\n\n00:00.000 --> 00:01.000\nFirst\n00:01.000 --> 00:02.000\nSecond",
            5,
        ),
        (
            "1\n00:00:00,000 --> 00:00:01,000\nFirst\n2\n00:00:01,000 --> 00:00:02,000\nSecond",
            5,
        ),
    ] {
        assert_eq!(parse(input.as_bytes()), Err(InvalidCue { line }));
    }
}

#[test]
fn broken_intervals_error_before_returning_partial_text() {
    use notebook_subtitles::ParseError::InvalidTiming;

    for timing in [
        "00:02.000 --> 00:02.000",
        "00:03.000 --> 00:02.000",
        "00:01.00 --> 00:02.000",
        "00:01.000 --> 00:02.000 --> 00:03.000",
        "00:01.000 -->",
    ] {
        let input = format!("WEBVTT\n\n00:00.000 --> 00:01.000\nFirst\n\n{timing}\nSecond");
        assert_eq!(parse(input.as_bytes()), Err(InvalidTiming { line: 6 }));
    }
}

#[test]
fn timestamp_bounds_are_checked_without_overflow() {
    use notebook_subtitles::ParseError::TimestampOutOfRange;

    let last = parse(b"WEBVTT\n\n99:59:59.998 --> 99:59:59.999\nLast").unwrap();
    assert_eq!(last.cues[0].end_ms, 359_999_999);
    for end in [
        "100:00:00.000",
        "00:60:00.000",
        "00:59:60.000",
        "9999999999999999999999999999:00:00.000",
    ] {
        let input = format!("WEBVTT\n\n00:00.001 --> {end}\nOut of bounds");
        assert_eq!(
            parse(input.as_bytes()),
            Err(TimestampOutOfRange { line: 3 })
        );
    }
    assert_eq!(
        parse(b"1\n00:00:00,000 --> 100:00:00,000\nOut of bounds"),
        Err(TimestampOutOfRange { line: 2 })
    );
}

#[test]
fn input_size_limit_is_inclusive_and_precedes_decoding() {
    let limit = 8 * 1024 * 1024;
    let mut bytes = b"WEBVTT\n\n00:00.000 --> 00:01.000\nAt the boundary\n\nNOTE\n".to_vec();
    bytes.resize(limit, b'x');
    assert_eq!(parse(&bytes).unwrap().text, "At the boundary");
    bytes.push(b'x');
    let oversized = parse(&bytes).unwrap_err();
    let report: &dyn std::error::Error = &oversized;
    assert!(report.to_string().contains("limit"));
    bytes[0] = 0xff;
    assert_eq!(parse(&bytes), Err(oversized));
}

#[test]
fn distinct_simultaneous_cues_are_not_treated_as_rolling_text() {
    let input = b"WEBVTT\n\n00:00.000 --> 00:01.000\nSpeaker A\nYes\n\n00:00.000 --> 00:01.000\nYes\nSpeaker B";
    let subtitles = parse(input).unwrap();
    assert_eq!(subtitles.cues.len(), 2);
    assert_eq!(subtitles.text, "Speaker A\nYes\nYes\nSpeaker B");
}

#[test]
fn orphaned_ruby_tags_do_not_erase_readable_text() {
    let input = "WEBVTT\n\n00:00.000 --> 00:01.000\n<rt>残す\nStill visible";
    assert_eq!(parse(input.as_bytes()).unwrap().text, "残す\nStill visible");
}
