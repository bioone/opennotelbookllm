//! Chapter locations in one immutable EPUB parse. Offsets count Unicode scalars.
use crate::{
    ApiError, Result,
    retrieval::{self, Chunk},
    store::Page,
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) const MAX_CHAPTERS: usize = 4096;
const MAX_TITLE_CHARS: usize = 200;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Chapter {
    pub(crate) ordinal: u32,
    pub(crate) title: String,
    pub(crate) start_char: usize,
    pub(crate) end_char: usize,
}

impl Chapter {
    /// The shape the desktop reads. The fields are fixed so an older reader
    /// cannot be handed a chapter whose position it would misread.
    pub(crate) fn json(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    pub(crate) fn position(&self) -> std::result::Result<(i64, i64), ApiError> {
        let start = i64::try_from(self.start_char)
            .map_err(|_| ApiError::validation("EPUB 章节位置超过限制"))?;
        let end = i64::try_from(self.end_char)
            .map_err(|_| ApiError::validation("EPUB 章节位置超过限制"))?;
        Ok((start, end))
    }
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS epub_chapters(
            version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL CHECK(ordinal>=0 AND ordinal<4096),
            title TEXT NOT NULL,
            start_char INTEGER NOT NULL CHECK(start_char>=0),
            end_char INTEGER NOT NULL CHECK(end_char>start_char),
            PRIMARY KEY(version_id,ordinal)
         );",
    )?;
    // A workspace can be opened again at an older recorded version, so the
    // column is added only when it is missing.
    let present: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('source_chat_turns') WHERE name='epub_chapter')",
        [],
        |row| row.get(0),
    )?;
    if !present {
        db.execute("ALTER TABLE source_chat_turns ADD COLUMN epub_chapter TEXT", [])?;
    }
    db.execute("UPDATE schema_meta SET version=40", [])?;
    Ok(())
}

fn ranges<'a>(content: &'a str, chapters: &[Chapter]) -> Result<Vec<&'a str>> {
    let invalid = || ApiError::validation("EPUB 章节必须按顺序完整覆盖正文，每章须含文字");
    if !(1..=MAX_CHAPTERS).contains(&chapters.len()) {
        return Err(ApiError::validation("EPUB 章节数量必须在 1 至 4096 之间"));
    }
    let mut chars = content.char_indices();
    let mut start_byte = 0;
    let mut previous_end = 0;
    let mut sections = Vec::with_capacity(chapters.len());
    for (index, chapter) in chapters.iter().enumerate() {
        if chapter.ordinal as usize != index
            || chapter.start_char != previous_end
            || chapter.end_char <= chapter.start_char
        {
            return Err(invalid());
        }
        if chapter.title.trim().is_empty()
            || chapter.title.chars().count() > MAX_TITLE_CHARS
            || chapter.title.chars().any(char::is_control)
        {
            return Err(ApiError::validation("EPUB 章节标题无效"));
        }
        let length = chapter.end_char - chapter.start_char;
        let (last_byte, last_char) = chars.nth(length - 1).ok_or_else(invalid)?;
        let end_byte = last_byte + last_char.len_utf8();
        let text = &content[start_byte..end_byte];
        if text.trim().is_empty() {
            return Err(invalid());
        }
        sections.push(text);
        start_byte = end_byte;
        previous_end = chapter.end_char;
    }
    if start_byte != content.len() {
        return Err(invalid());
    }
    Ok(sections)
}

pub(crate) fn validate(content: &str, chapters: &[Chapter]) -> Result<()> {
    ranges(content, chapters).map(|_| ())
}

/// The chapter a source position falls in.
pub(crate) fn at(chapters: &[Chapter], start_char: usize) -> Option<&Chapter> {
    chapters
        .iter()
        .find(|chapter| chapter.start_char <= start_char && start_char < chapter.end_char)
}

/// The chapter's own text, cut from the text it was read from.
pub(crate) fn chapter_text<'a>(content: &'a str, chapter: &Chapter) -> Option<&'a str> {
    let last_scalar = chapter.end_char.checked_sub(chapter.start_char)?.checked_sub(1)?;
    let (start, _) = content.char_indices().nth(chapter.start_char)?;
    let (last, scalar) = content[start..].char_indices().nth(last_scalar)?;
    content.get(start..start + last + scalar.len_utf8())
}

pub(crate) fn decode(value: &Value, content: &str) -> Result<Vec<Chapter>> {
    if !value.as_array().is_some_and(|values| (1..=MAX_CHAPTERS).contains(&values.len())) {
        return Err(ApiError::validation("EPUB 章节列表格式或数量无效"));
    }
    let chapters = Vec::<Chapter>::deserialize(value)
        .map_err(|_| ApiError::validation("EPUB 章节的标题或位置格式无效"))?;
    validate(content, &chapters)?;
    Ok(chapters)
}

/// One chapter as a backup carries it. Only its shape is checked here; whether
/// it still describes the restored text is checked against that text.
pub(crate) fn decode_one(value: &Value) -> Result<Chapter> {
    Chapter::deserialize(value).map_err(|_| ApiError::validation("EPUB 章节的标题或位置格式无效"))
}

pub(crate) fn list(db: &Connection, version_id: &str) -> Result<Vec<Chapter>> {
    let mut statement = db.prepare(
        "SELECT ordinal,title,start_char,end_char FROM epub_chapters
         WHERE version_id=?1 ORDER BY ordinal",
    )?;
    let position = |column: usize, row: &rusqlite::Row<'_>| -> std::result::Result<usize, rusqlite::Error> {
        let value: i64 = row.get(column)?;
        usize::try_from(value).map_err(|error| rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Integer,
            Box::new(error),
        ))
    };
    Ok(statement.query_map([version_id], |row| {
        Ok(Chapter {
            ordinal: row.get(0)?,
            title: row.get(1)?,
            start_char: position(2, row)?,
            end_char: position(3, row)?,
        })
    })?.collect::<std::result::Result<_, _>>()?)
}

pub(crate) fn save(db: &Connection, version_id: &str, chapters: &[Chapter]) -> Result<()> {
    let mut statement = db.prepare(
        "INSERT INTO epub_chapters(version_id,ordinal,title,start_char,end_char)
         VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(version_id,ordinal) DO UPDATE SET
           title=excluded.title,start_char=excluded.start_char,end_char=excluded.end_char",
    )?;
    for chapter in chapters {
        let (start, end) = chapter.position()?;
        statement.execute(params![version_id, chapter.ordinal, chapter.title, start, end])?;
    }
    Ok(())
}

pub(crate) fn chunk_book(
    source_id: &str,
    title: &str,
    content: &str,
    chapters: &[Chapter],
) -> Result<Vec<Chunk>> {
    let mut chunks = Vec::new();
    for (chapter, text) in chapters.iter().zip(ranges(content, chapters)?) {
        let offset = i64::try_from(chapter.start_char)
            .map_err(|_| ApiError::validation("EPUB 章节位置超过限制"))?;
        let page = Page { page: None, text: text.to_owned() };
        for mut chunk in retrieval::chunk_pages(source_id, title, &[page]) {
            chunk.ordinal = chunks.len() as i64;
            chunk.start_char += offset;
            chunk.end_char += offset;
            chunks.push(chunk);
        }
    }
    Ok(chunks)
}
