//! Faithful port of lfnovo/open-notebook text_utils.py (MIT, Luis Novo).
#![forbid(unsafe_code)]

use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use unicode_general_category::{GeneralCategory as Gc, get_general_category};

fn py_space(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{1c}'..='\u{1f}')
}

pub fn remove_non_ascii(text: String) -> Result<String, String> {
    Ok(text.chars().filter(char::is_ascii).collect())
}

pub fn remove_non_printable(text: String) -> Result<String, String> {
    let normalized: String = text
        .chars()
        .filter_map(|c| {
            let c = match c {
                '\u{2000}'..='\u{200b}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{a0}' => ' ',
                '\u{2028}' | '\u{2029}' | '\r' => '\n',
                _ => c,
            };
            let category = get_general_category(c);
            if matches!(
                category,
                Gc::Control | Gc::Format | Gc::Surrogate | Gc::PrivateUse | Gc::Unassigned
            ) && !matches!(c, '\n' | '\t')
            {
                None
            } else {
                Some(c)
            }
        })
        .collect();
    Ok(normalized
        .trim_matches(py_space)
        .chars()
        .filter(|&c| {
            matches!(
                get_general_category(c),
                Gc::UppercaseLetter
                    | Gc::LowercaseLetter
                    | Gc::TitlecaseLetter
                    | Gc::ModifierLetter
                    | Gc::OtherLetter
                    | Gc::DecimalNumber
                    | Gc::LetterNumber
                    | Gc::OtherNumber
            ) || py_space(c)
                || "_.,!?-".contains(c)
        })
        .collect())
}

static THINK_PATTERN: LazyLock<Result<Regex, String>> =
    LazyLock::new(|| Regex::new(r"(?s)<think>(.*?)</think>").map_err(|e| e.to_string()));
static BLANK_LINES: LazyLock<Result<Regex, String>> = LazyLock::new(|| {
    Regex::new(r"\n[\s\x{1c}-\x{1f}]*\n[\s\x{1c}-\x{1f}]*\n").map_err(|e| e.to_string())
});

fn thinking_pair(content: &str) -> Result<(String, String), String> {
    if content.chars().count() > 100_000 {
        return Ok((String::new(), content.to_string()));
    }
    let pattern = THINK_PATTERN.as_ref().map_err(Clone::clone)?;
    let parts: Vec<String> = pattern
        .captures_iter(content)
        .map(|capture| capture[1].trim_matches(py_space).to_string())
        .collect();
    if !parts.is_empty() {
        let cleaned = pattern.replace_all(content, "");
        let blank_lines = BLANK_LINES.as_ref().map_err(Clone::clone)?;
        return Ok((
            parts.join("\n\n"),
            blank_lines
                .replace_all(&cleaned, "\n\n")
                .trim_matches(py_space)
                .to_string(),
        ));
    }
    if let Some(end) = content.find("</think>") {
        return Ok((
            content[..end].trim_matches(py_space).to_string(),
            content[end + "</think>".len()..]
                .trim_matches(py_space)
                .to_string(),
        ));
    }
    if let Some(thinking) = content.trim_start_matches(py_space).strip_prefix("<think>") {
        return Ok((thinking.trim_matches(py_space).to_string(), String::new()));
    }
    Ok((String::new(), content.to_string()))
}

pub fn parse_thinking_content(content: String) -> Result<Value, String> {
    let (thinking, cleaned) = thinking_pair(&content)?;
    Ok(json!({"$tuple": [thinking, cleaned]}))
}

pub fn clean_thinking_content(content: String) -> Result<String, String> {
    Ok(thinking_pair(&content)?.1)
}

fn py_quote(text: &str) -> String {
    let quote = if text.contains('\'') && !text.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::from(quote);
    for c in text.chars() {
        match c {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\\' => out.push_str("\\\\"),
            c if c == quote => {
                out.push('\\');
                out.push(c);
            }
            c if c != ' '
                && matches!(
                    get_general_category(c),
                    Gc::Control
                        | Gc::Format
                        | Gc::Surrogate
                        | Gc::PrivateUse
                        | Gc::Unassigned
                        | Gc::SpaceSeparator
                        | Gc::LineSeparator
                        | Gc::ParagraphSeparator
                ) =>
            {
                let n = c as u32;
                if n <= 255 {
                    out.push_str(&format!("\\x{n:02x}"));
                } else if n <= 65535 {
                    out.push_str(&format!("\\u{n:04x}"));
                } else {
                    out.push_str(&format!("\\U{n:08x}"));
                }
            }
            _ => out.push(c),
        }
    }
    out.push(quote);
    out
}

fn py_repr(value: &Value, quote_string: bool) -> String {
    match value {
        Value::Null => "None".into(),
        Value::Bool(true) => "True".into(),
        Value::Bool(false) => "False".into(),
        Value::String(s) => {
            if quote_string {
                py_quote(s)
            } else {
                s.clone()
            }
        }
        Value::Number(n) => {
            let s = n.to_string();
            if let Some((base, exponent)) = s.split_once('e')
                && let Ok(e) = exponent.parse::<i32>()
            {
                return format!("{base}e{e:+03}");
            }
            s
        }
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(|v| py_repr(v, true))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Object(object) => {
            if object.len() == 1 {
                if let Some(Value::String(n)) = object.get("$int") {
                    return n.clone();
                }
                if let Some(Value::String(n)) = object.get("$num") {
                    return match n.as_str() {
                        "NaN" => "nan",
                        "Infinity" => "inf",
                        "-Infinity" => "-inf",
                        "-0" => "-0.0",
                        _ => n,
                    }
                    .to_string();
                }
            }
            format!(
                "{{{}}}",
                object
                    .iter()
                    .map(|(k, v)| format!("{}: {}", py_quote(k), py_repr(v, true)))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    }
}

fn py_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "NoneType",
        Value::Bool(_) => "bool",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
        Value::Number(n) => {
            if n.is_f64() {
                "float"
            } else {
                "int"
            }
        }
    }
}

pub fn extract_text_content(content: Value) -> Result<String, String> {
    match content {
        Value::Null => Ok(String::new()),
        Value::String(text) => Ok(text),
        Value::Array(parts) => {
            let mut text_parts = Vec::new();
            for part in &parts {
                if let Value::String(text) = part {
                    text_parts.push(Value::String(text.clone()));
                } else if let Value::Object(object) = part
                    && let Some(text) = object.get("text")
                {
                    text_parts.push(text.clone());
                }
            }
            let mut out = String::new();
            for (index, part) in text_parts.iter().enumerate() {
                match part {
                    Value::String(text) => out.push_str(text),
                    _ => {
                        return Err(format!(
                            "TypeError: sequence item {index}: expected str instance, {} found",
                            py_type(part)
                        ));
                    }
                }
            }
            Ok(out)
        }
        value => Ok(py_repr(&value, false)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reasoning_tags_preserve_answer_and_unicode() -> Result<(), String> {
        assert_eq!(
            thinking_pair("<think> 思考 </think>答案🧬")?,
            ("思考".into(), "答案🧬".into())
        );
        assert_eq!(
            thinking_pair("a</think> answer ")?,
            ("a".into(), "answer".into())
        );
        assert_eq!(
            thinking_pair(" \u{1c}<think>未完成")?,
            ("未完成".into(), String::new())
        );
        assert_eq!(
            thinking_pair("<think>x</think>\n\n\n A <think>y</think>")?,
            ("x\n\ny".into(), "A".into())
        );
        assert_eq!(
            thinking_pair("  plain  ")?,
            (String::new(), "  plain  ".into())
        );
        Ok(())
    }

    #[test]
    fn normalization_and_content_parts() -> Result<(), String> {
        assert_eq!(remove_non_ascii("研究 abc🧬".into())?, " abc");
        assert_eq!(
            remove_non_printable("\u{200b}中文 café\u{a0}β\r\n\u{0}🧬!".into())?,
            "中文 café β\n\n!"
        );
        assert_eq!(
            extract_text_content(json!([{"type":"text","text":"α"},"β",{"image":"x"}]))?,
            "αβ"
        );
        assert!(extract_text_content(json!([{"text":null}])).is_err());
        assert_eq!(extract_text_content(json!({"a":true}))?, "{'a': True}");
        Ok(())
    }

    #[test]
    fn long_input_limit_counts_python_codepoints() -> Result<(), String> {
        let value = format!("<think>{}</think>answer", "中".repeat(100_001));
        assert_eq!(thinking_pair(&value)?, (String::new(), value));
        Ok(())
    }
}
