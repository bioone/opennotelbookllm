use std::cell::Cell;

use crate::Error;

// ZIP and XML budgets alone do not bound generated text: a small package can
// reference the same large string many times or describe huge runs of blanks.
const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
const MAX_WORK_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct TextBudget(Cell<usize>);

impl TextBudget {
    pub(crate) fn buffer(&self) -> Text<'_> {
        Text {
            output: String::new(),
            budget: self,
        }
    }
}

pub(crate) struct Text<'a> {
    output: String,
    budget: &'a TextBudget,
}

impl Text<'_> {
    pub(crate) fn append(&mut self, value: &str) -> Result<(), Error> {
        self.repeat(value, 1)
    }

    pub(crate) fn block(&mut self, body: &str, separator: &str) -> Result<(), Error> {
        if !body.trim().is_empty() {
            if self.len() > 0 {
                self.append(separator)?;
            }
            self.append(body)?;
        }
        Ok(())
    }

    /// A natural boundary in plain text, not a coordinate or a PDF page.
    pub(crate) fn section(&mut self, label: &str, body: &str) -> Result<(), Error> {
        if !body.trim().is_empty() {
            if self.len() > 0 {
                self.append("\n\n")?;
            }
            self.append("[")?;
            self.append(label)?;
            self.append("]\n")?;
            self.append(body.trim_end_matches('\n'))?;
        }
        Ok(())
    }

    pub(crate) fn repeat(&mut self, value: &str, count: usize) -> Result<(), Error> {
        self.repeat_prefixed("", value, count)
    }

    pub(crate) fn repeat_prefixed(
        &mut self,
        prefix: &str,
        value: &str,
        count: usize,
    ) -> Result<(), Error> {
        let bytes_per_copy = prefix.len() + value.len();
        if bytes_per_copy == 0 || count == 0 {
            return Ok(());
        }
        let worked = self.budget.0.get();
        let remaining = (MAX_TEXT_BYTES - self.len()).min(MAX_WORK_BYTES - worked);
        if count > remaining / bytes_per_copy {
            return Err(Error::LimitExceeded);
        }
        let bytes = bytes_per_copy * count;
        self.budget.0.set(worked + bytes);
        let start = self.len();
        self.output.reserve(bytes);
        self.output.push_str(prefix);
        self.output.push_str(value);
        // Copy whole repetitions so every copied range is on UTF-8 boundaries.
        let mut copied = bytes_per_copy;
        while copied < bytes {
            let chunk = copied.min(bytes - copied);
            self.output.extend_from_within(start..start + chunk);
            copied += chunk;
        }
        Ok(())
    }

    pub(crate) fn len(&self) -> usize {
        self.output.len()
    }

    pub(crate) fn truncate(&mut self, pos: usize) {
        self.output.truncate(pos);
    }

    pub(crate) fn finish(self) -> String {
        self.output
    }
}
