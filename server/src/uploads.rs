//! Multipart parsing and file-type checks for uploads.

use crate::error::{AppError, AppResult};
use axum::extract::Multipart;
use std::collections::HashMap;

pub struct UploadedFile {
    pub filename: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
}

pub struct Form {
    pub fields: HashMap<String, String>,
    pub file: Option<UploadedFile>,
}

/// Read a multipart form with at most one file part (named `file`).
pub async fn read_form(mut mp: Multipart, max_bytes: usize) -> AppResult<Form> {
    let mut fields = HashMap::new();
    let mut file = None;
    while let Some(field) = mp
        .next_field()
        .await
        .map_err(|e| AppError::bad(format!("Invalid upload: {e}")))?
    {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            let filename = sanitize_filename(field.file_name().unwrap_or("file"));
            let content_type = field
                .content_type()
                .map(|s| s.to_string())
                .unwrap_or_else(|| mime_guess::from_path(&filename).first_or_octet_stream().to_string());
            let bytes = field
                .bytes()
                .await
                .map_err(|e| AppError::bad(format!("Upload failed: {e}")))?;
            if bytes.len() > max_bytes {
                return Err(AppError::bad(format!(
                    "File too large (max {} KB)",
                    max_bytes / 1024
                )));
            }
            if bytes.is_empty() {
                return Err(AppError::bad("File is empty"));
            }
            file = Some(UploadedFile {
                filename,
                content_type,
                bytes: bytes.to_vec(),
            });
        } else {
            let text = field.text().await.unwrap_or_default();
            fields.insert(name, text.chars().take(2000).collect());
        }
    }
    Ok(Form { fields, file })
}

/// Keep filenames URL- and filesystem-safe.
pub fn sanitize_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("file");
    let cleaned: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    let out: String = trimmed.chars().rev().take(100).collect::<Vec<_>>().into_iter().rev().collect();
    if out.is_empty() { "file".into() } else { out }
}

/// Identify an image by its magic bytes. Returns (extension, animated?).
pub fn sniff_image(bytes: &[u8]) -> Option<(&'static str, bool)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        // APNG has an acTL chunk before the first IDAT
        let animated = find(bytes, b"acTL").is_some_and(|a| find(bytes, b"IDAT").is_none_or(|i| a < i));
        return Some(("png", animated));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        // more than one image descriptor following a graphic control extension
        let frames = bytes.windows(2).filter(|w| w == b"\x21\xF9").count();
        return Some(("gif", frames > 1));
    }
    if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("webp", find(bytes, b"ANIM").is_some()));
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(("jpg", false));
    }
    None
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Pixel dimensions for PNG/GIF/WEBP(VP8X) headers; None if unknown.
pub fn image_size(bytes: &[u8]) -> Option<(i64, i64)> {
    if bytes.starts_with(b"\x89PNG") && bytes.len() >= 24 {
        let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some((w as i64, h as i64));
    }
    if bytes.starts_with(b"GIF8") && bytes.len() >= 10 {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]);
        let h = u16::from_le_bytes([bytes[8], bytes[9]]);
        return Some((w as i64, h as i64));
    }
    if bytes.len() >= 30 && &bytes[12..16] == b"VP8X" {
        let w = 1 + (bytes[24] as i64 | (bytes[25] as i64) << 8 | (bytes[26] as i64) << 16);
        let h = 1 + (bytes[27] as i64 | (bytes[28] as i64) << 8 | (bytes[29] as i64) << 16);
        return Some((w, h));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filenames_are_sanitized() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("my cat.png"), "my_cat.png");
        assert_eq!(sanitize_filename(".hidden"), "hidden");
        assert_eq!(sanitize_filename(""), "file");
    }
    #[test]
    fn sniffs_images() {
        assert_eq!(sniff_image(b"GIF89a\x01\x00\x01\x00"), Some(("gif", false)));
        assert_eq!(sniff_image(b"\x89PNG\r\n\x1a\nxxxxIDAT"), Some(("png", false)));
        assert!(sniff_image(b"<html>").is_none());
    }
}
