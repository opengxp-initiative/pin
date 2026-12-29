//! Folder-confined document access. The operating-system layer is files_unix.rs (descriptor-relative opens)
//! or files_windows.rs (handle checks, because Windows has no `openat`); the rules that do not depend on the
//! platform live here and in confine.rs.
use crate::model::{Result, MAX_BYTES};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};

#[cfg(unix)]
#[path = "files_unix.rs"]
mod os;
#[cfg(windows)]
#[path = "files_windows.rs"]
mod os;
#[cfg(unix)]
pub(crate) use os::open_at;
pub use os::{check_root, destination_bytes, file_id, open_root, read, reviewed_write};
#[cfg(windows)]
pub(crate) use os::{directory_names, open_listed};

pub fn destination_digest(root: &File, relative: &str) -> Result<Option<String>> {
    Ok(destination_bytes(root, relative)?.map(|bytes| digest(&bytes)))
}
pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn format(relative: &str) -> Result<String> {
    let ext = Path::new(relative)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if !["txt", "md", "pdf", "docx"].contains(&ext.as_str()) {
        return Err("Supported formats: TXT, Markdown, text PDF and DOCX".into());
    }
    Ok(ext)
}
/// Pin writes only Markdown and DOCX, so a destination snapshot never reads any other file into the renderer.
pub fn writable_format(relative: &str) -> Result<String> {
    let ext = format(relative)?;
    if !["md", "docx"].contains(&ext.as_str()) {
        return Err("Draft destination must be Markdown or DOCX".into());
    }
    Ok(ext)
}
fn bounded_read(mut file: File) -> Result<Vec<u8>> {
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err("Only regular documents up to 10 MiB can be read".into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Document grew beyond size limit".into());
    }
    Ok(bytes)
}
