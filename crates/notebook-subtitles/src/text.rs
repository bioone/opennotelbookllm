use crate::{Format, timestamp};

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub(super) enum MarkupState {
    #[default]
    Plain,
    Ruby,
    Annotation,
}

/// Walk only the original cue text. Decoded entities are never parsed as tags.
pub(super) fn clean_line(mut input: &str, format: Format, state: &mut MarkupState) -> String {
    let mut output = String::new();
    let markers: &[char] = match format {
        Format::WebVtt => &['<', '&'],
        Format::Srt => &['<', '&', '{'],
    };
    while let Some(at) = input.find(markers) {
        if *state != MarkupState::Annotation {
            output.push_str(&input[..at]);
        }
        let (mark, rest) = input[at..].split_at(1);
        if mark == "<"
            && let Some(end) = rest.find(['<', '>'])
            && rest.as_bytes()[end] == b'>'
        {
            let tag = &rest[..end];
            let replacement = match format {
                Format::WebVtt => webvtt_tag(tag, state).then_some(""),
                Format::Srt => srt_tag(tag),
            };
            if let Some(replacement) = replacement {
                output.push_str(replacement);
                input = &rest[end + 1..];
                continue;
            }
        }
        if mark == "{"
            && rest.starts_with('\\')
            && let Some(end) = rest.find(['{', '}'])
            && rest.as_bytes()[end] == b'}'
            && srt_override(&rest[..end])
        {
            input = &rest[end + 1..];
            continue;
        }
        if mark == "&"
            && let Some(end) = rest.bytes().take(16).position(|byte| byte == b';')
            && let Some(decoded) = entity(&rest[..end], format)
        {
            if *state != MarkupState::Annotation {
                output.push(decoded);
            }
            input = &rest[end + 1..];
            continue;
        }
        if *state != MarkupState::Annotation {
            output.push_str(mark);
        }
        input = rest;
    }
    if *state != MarkupState::Annotation {
        output.push_str(input);
    }
    output
}

fn webvtt_tag(tag: &str, state: &mut MarkupState) -> bool {
    if let Some(name) = tag.strip_prefix('/') {
        match name {
            "ruby" => *state = MarkupState::Plain,
            "rt" if *state == MarkupState::Annotation => *state = MarkupState::Ruby,
            _ => {}
        }
        return matches!(name, "b" | "i" | "u" | "c" | "v" | "lang" | "ruby" | "rt");
    }
    if tag.as_bytes().first().is_some_and(u8::is_ascii_digit) {
        return timestamp(tag, 0, Format::WebVtt).is_ok();
    }
    let (name_and_classes, annotation) = tag.split_once([' ', '\t']).unwrap_or((tag, ""));
    let name = name_and_classes.split('.').next().unwrap_or("");
    if !annotation.is_empty() && !matches!(name, "v" | "lang") {
        return false;
    }
    match name {
        "ruby" if *state == MarkupState::Plain => *state = MarkupState::Ruby,
        "rt" if *state == MarkupState::Ruby => *state = MarkupState::Annotation,
        _ => {}
    }
    matches!(name, "b" | "i" | "u" | "c" | "v" | "lang" | "ruby" | "rt")
}

fn srt_tag(tag: &str) -> Option<&'static str> {
    let tag = tag.trim_end_matches([' ', '\t']);
    let (closing, tag) = if let Some(tag) = tag.strip_prefix('/') {
        (true, tag)
    } else {
        (false, tag)
    };
    let (name, tail) = tag
        .find([' ', '\t', '/'])
        .map_or((tag, ""), |at| tag.split_at(at));
    let tail = tail.trim_matches([' ', '\t']);
    if !closing && name.eq_ignore_ascii_case("br") && matches!(tail, "" | "/") {
        return Some("\n");
    }
    if name.eq_ignore_ascii_case("font") && (!closing || tail.is_empty())
        || tail.is_empty()
            && ["b", "i", "u", "s"]
                .iter()
                .any(|tag| name.eq_ignore_ascii_case(tag))
    {
        return Some("");
    }
    None
}

fn srt_override(tag: &str) -> bool {
    tag.strip_prefix('\\').is_some_and(|commands| {
        commands.split('\\').all(|command| {
            let name_end = command.bytes().take_while(u8::is_ascii_alphabetic).count();
            let (name, args) = command.split_at(name_end);
            matches!(
                name,
                "a" | "an" | "b" | "i" | "u" | "s" | "c" | "pos" | "move" | "fs"
            ) && args.as_bytes().first().is_some_and(|byte| {
                byte.is_ascii_digit() || matches!(byte, b'(' | b'&' | b'+' | b'-')
            })
        })
    })
}

fn entity(name: &str, format: Format) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "nbsp" => '\u{a0}',
        "lrm" => '\u{200e}',
        "rlm" => '\u{200f}',
        "quot" if format == Format::Srt => '"',
        "apos" if format == Format::Srt => '\'',
        _ if format == Format::Srt => return numeric_entity(name),
        _ => return None,
    })
}

fn numeric_entity(name: &str) -> Option<char> {
    let number = name.strip_prefix('#')?;
    let value = if let Some(hex) = number.strip_prefix(['x', 'X']) {
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        u32::from_str_radix(hex, 16).ok()?
    } else {
        if !number.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        number.parse().ok()?
    };
    char::from_u32(value).filter(|c| !c.is_control())
}
