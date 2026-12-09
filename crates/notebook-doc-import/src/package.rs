use std::{collections::HashMap, io::Read};

use flate2::bufread::DeflateDecoder;
use rawzip::{CompressionMethod, ZipArchive, ZipArchiveEntryWayfinder, ZipSliceArchive};

use crate::Error;

const MAX_ARCHIVE_BYTES: usize = 100 * 1024 * 1024;
const MAX_ENTRIES: u64 = 4096;
const MAX_NAME_BYTES: usize = 1024;
const MAX_PART_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// EPUB resource URLs refer to decoded ZIP entry names, relative to the OPF.
pub(crate) fn resolve_epub_href(base: &str, reference: &str) -> Result<String, Error> {
    resolve_part(base, reference, false)
}

/// Navigation may address a fragment in an already selected local XHTML part.
/// The fragment never participates in archive lookup.
pub(crate) fn resolve_epub_toc_href(
    base: &str,
    reference: &str,
) -> Result<(String, Option<String>), Error> {
    let (path, fragment) = reference.split_once('#')
        .map_or((reference, None), |(path, fragment)| (path, Some(fragment)));
    let path = if path.is_empty() && fragment.is_some() && !base.is_empty() {
        base.to_owned()
    } else {
        resolve_epub_href(base, path)?
    };
    let Some(fragment) = fragment.filter(|fragment| !fragment.is_empty()) else {
        return Ok((path, None));
    };
    if fragment.len() > MAX_NAME_BYTES * 3 {
        return Err(Error::UnsafePath);
    }
    let fragment = decode_reference(fragment)?;
    if fragment.len() > MAX_NAME_BYTES || fragment.chars().any(char::is_control) {
        return Err(Error::UnsafePath);
    }
    Ok((path, Some(fragment.into_owned())))
}

/// OPC uses the escaped part URI (without its leading slash) as the ZIP name.
pub(crate) fn resolve_opc_target(reference: &str) -> Result<String, Error> {
    resolve_opc_relationship("", reference)
}

pub(crate) fn resolve_opc_relationship(base: &str, reference: &str) -> Result<String, Error> {
    if let Some(absolute) = reference.strip_prefix('/') {
        resolve_part("", absolute, true)
    } else {
        resolve_part(base, reference, true)
    }
}

fn resolve_part(base: &str, reference: &str, keep_escapes: bool) -> Result<String, Error> {
    if reference.is_empty()
        || reference.contains(['?', '#'])
        || reference.len() > MAX_NAME_BYTES * 3
    {
        return Err(Error::UnsafePath);
    }
    let mut components: Vec<_> = base.rsplit_once('/').map_or_else(Vec::new, |(dir, _)| {
        dir.split('/').map(std::borrow::Cow::Borrowed).collect()
    });
    for component in reference.split('/') {
        let decoded = decode_reference(component)?;
        match decoded.as_ref() {
            "" => return Err(Error::UnsafePath),
            "." => (),
            ".." => {
                components.pop().ok_or(Error::UnsafePath)?;
            }
            name if name.contains(['/', '\\', ':']) || name.chars().any(char::is_control) => {
                return Err(Error::UnsafePath);
            }
            _ if keep_escapes => components.push(std::borrow::Cow::Borrowed(component)),
            _ => components.push(decoded),
        }
    }
    let path = components.join("/");
    if path.is_empty() || path.len() > MAX_NAME_BYTES {
        return Err(Error::UnsafePath);
    }
    Ok(path)
}

fn decode_reference(reference: &str) -> Result<std::borrow::Cow<'_, str>, Error> {
    if !reference.split('%').skip(1).all(|tail| {
        tail.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) {
        return Err(Error::UnsafePath);
    }
    percent_encoding::percent_decode_str(reference).decode_utf8().map_err(|_| Error::UnsafePath)
}

struct Member {
    location: ZipArchiveEntryWayfinder,
    compression: CompressionMethod,
    unsupported: bool,
}

pub(crate) struct Package<'a> {
    archive: ZipSliceArchive<&'a [u8]>,
    members: HashMap<String, Member>,
    remaining_inflated: u64,
    remaining_compressed: u64,
}

impl<'a> Package<'a> {
    pub(crate) fn open(bytes: &'a [u8]) -> Result<Self, Error> {
        if bytes.len() > MAX_ARCHIVE_BYTES {
            return Err(Error::LimitExceeded);
        }
        let archive = ZipArchive::from_slice(bytes).map_err(|_| Error::InvalidArchive)?;
        let count = archive.entries_hint();
        if count > MAX_ENTRIES {
            return Err(Error::LimitExceeded);
        }
        let mut ranges = Vec::new();
        let mut members = HashMap::new();
        let mut entries = archive.entries();
        while let Some(entry) = entries.next_entry().map_err(|_| Error::InvalidArchive)? {
            if ranges.len() as u64 == MAX_ENTRIES {
                return Err(Error::LimitExceeded);
            }
            let name = entry.file_path().as_bytes();
            if name.len() > MAX_NAME_BYTES {
                return Err(Error::LimitExceeded);
            }
            let name = std::str::from_utf8(name).map_err(|_| Error::InvalidArchive)?;
            let location = entry.wayfinder();
            let local = archive
                .get_entry(location)
                .map_err(|_| Error::InvalidArchive)?;
            let header = local.local_header();
            let (_, end) = local.compressed_data_range();
            if end > archive.directory_offset()
                || header.file_path().as_bytes() != name.as_bytes()
                || header.compression_method() != entry.compression_method()
                || header.flags() != entry.flags()
            {
                return Err(Error::InvalidArchive);
            }
            ranges.push((entry.local_header_offset(), end));
            let unsupported =
                entry.is_dir() || entry.flags().is_encrypted() || entry.mode().is_symlink();
            let member = Member {
                location,
                compression: entry.compression_method(),
                unsupported,
            };
            if members.insert(name.to_owned(), member).is_some() {
                return Err(Error::InvalidArchive);
            }
        }
        ranges.sort_unstable();
        if ranges.len() as u64 != count || ranges.windows(2).any(|w| w[0].1 > w[1].0) {
            return Err(Error::InvalidArchive);
        }
        Ok(Self {
            archive,
            members,
            remaining_inflated: MAX_TOTAL_BYTES,
            remaining_compressed: MAX_ARCHIVE_BYTES as u64,
        })
    }

    pub(crate) fn read(&mut self, name: &str) -> Result<Vec<u8>, Error> {
        let member = self.members.get(name).ok_or(Error::MissingPart)?;
        if member.unsupported {
            return Err(Error::UnsupportedPart);
        }
        let size = member.location.uncompressed_size_hint();
        let compressed_size = member.location.compressed_size_hint();
        if size > MAX_PART_BYTES.min(self.remaining_inflated)
            || compressed_size > self.remaining_compressed
        {
            return Err(Error::LimitExceeded);
        }
        let part = self
            .archive
            .get_entry(member.location)
            .map_err(|_| Error::InvalidArchive)?;
        let mut bytes = Vec::new();
        // Bound actual output as well as the untrusted size hint, with one byte
        // of headroom so a legitimate member reaches EOF and gets verified.
        let result = match member.compression {
            CompressionMethod::STORE => part
                .verifying_reader(part.data())
                .take(size + 1)
                .read_to_end(&mut bytes),
            CompressionMethod::DEFLATE => part
                .verifying_reader(DeflateDecoder::new(part.data()))
                .take(size + 1)
                .read_to_end(&mut bytes),
            _ => return Err(Error::UnsupportedPart),
        };
        result.map_err(|_| Error::InvalidArchive)?;
        if bytes.len() as u64 != size {
            return Err(Error::InvalidArchive);
        }
        self.remaining_inflated -= size;
        self.remaining_compressed -= compressed_size;
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use super::*;

    #[test]
    fn rereading_an_entry_spends_the_compressed_byte_budget() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zip.start_file("chapter.xhtml", options).unwrap();
        zip.write_all(b"x").unwrap();
        let archive = zip.finish().unwrap().into_inner();
        let mut package = Package::open(&archive).unwrap();
        package.remaining_compressed = package.members["chapter.xhtml"]
            .location
            .compressed_size_hint();

        assert!(package.remaining_compressed > 0);
        assert_eq!(&package.read("chapter.xhtml").unwrap(), b"x");
        assert_eq!(package.read("chapter.xhtml"), Err(Error::LimitExceeded));
    }
}
