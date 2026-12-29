//! Offline only. The caller supplies text, never an executable, model path or endpoint.
use crate::{model::Result, shell};
use serde::Serialize;

#[derive(Serialize)]
pub struct Span {
    start: u32,
    end: u32,
    kind: &'static str,
    score: f32,
}

#[tauri::command]
pub async fn detect_chat_pii(window: tauri::WebviewWindow, text: String) -> Result<Vec<Span>> {
    shell::only(window.label(), &["main", "quick"])?;
    if text.is_empty() || text.encode_utf16().count() > 12000 {
        return Err("Use a shorter message for local detection".into());
    }
    #[cfg(feature = "gliner")]
    {
        use tauri::Manager;
        let dir = window
            .path()
            .resource_dir()
            .map_err(|_| "Missing model")?
            .join("gliner");
        tauri::async_runtime::spawn_blocking(move || local::scan(&dir, &text))
            .await
            .map_err(|_| "Local check failed")?
    }
    #[cfg(not(feature = "gliner"))]
    Err("Install the GLiNER edition of Pin for Mac".into())
}

#[cfg(feature = "gliner")]
mod local {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        ffi::CString,
        fs::File,
        io,
        path::Path,
        sync::{Mutex, OnceLock},
    };

    #[derive(Default, Clone)]
    #[repr(C)]
    struct Hit {
        start: u32,
        end: u32,
        kind: u32,
        score: f32,
    }
    extern "C" {
        fn pin_gliner(
            directory: *const std::ffi::c_char,
            bytes: *const u8,
            size: usize,
            out: *mut Hit,
            capacity: usize,
        ) -> i32;
    }

    fn verify(dir: &Path) -> Result<()> {
        for (file, expected) in [
            (
                "tokenizer.json",
                "914bd3c8fb7b525af9e23b60d0ec7b1248ddb2b99014efd9c02ebeb022f8cab7",
            ),
            (
                "model_q4.onnx",
                "61b3eb400693ab2a37764d3f5b2c898fbd7e192b7931f546fd3585fc15b9e8c1",
            ),
        ] {
            let mut reader = File::open(dir.join(file)).map_err(|_| "Missing model")?;
            let mut hash = Sha256::new();
            let mut buffer = vec![0_u8; 1024 * 1024];
            loop {
                let n = io::Read::read(&mut reader, &mut buffer).map_err(|_| "Unreadable model")?;
                if n == 0 {
                    break;
                }
                hash.update(&buffer[..n]);
            }
            if format!("{:x}", hash.finalize()) != expected {
                return Err("Model verification failed".into());
            }
        }
        Ok(())
    }

    pub(super) fn scan(dir: &Path, text: &str) -> Result<Vec<Span>> {
        static VERIFIED: OnceLock<Result<()>> = OnceLock::new();
        static SCAN: Mutex<()> = Mutex::new(());
        let _guard = SCAN.lock().map_err(|_| "Local detector unavailable")?;
        VERIFIED.get_or_init(|| verify(dir)).clone()?;
        let path = CString::new(dir.as_os_str().as_encoded_bytes()).map_err(|_| "Invalid path")?;
        let mut hits = vec![Hit::default(); 10000];
        // The adapter bounds every write by capacity and retains neither pointer after the call.
        let count = unsafe {
            pin_gliner(
                path.as_ptr(),
                text.as_ptr(),
                text.len(),
                hits.as_mut_ptr(),
                hits.len(),
            )
        };
        let valid = hits.get(..count as usize).ok_or("Local detection failed")?;
        let kinds = ["person", "organization", "email", "phone", "address"];
        valid
            .iter()
            .map(|hit| {
                Ok(Span {
                    start: hit.start,
                    end: hit.end,
                    score: hit.score,
                    kind: kinds.get(hit.kind as usize).ok_or("Invalid label")?,
                })
            })
            .collect()
    }

    /// @req FR-39 INV-14
    #[test]
    fn offline_bilingual_model_uses_utf16_offsets() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/pii/gliner");
        for (text, name) in [
            (
                "📌 Am Dienstag besucht Lena Müller die Niederlassung.",
                "Lena Müller",
            ),
            ("📌 We met Anna Weber in Berlin yesterday.", "Anna Weber"),
        ] {
            let hits = scan(&root, text).expect("offline scan");
            let start = text[..text.find(name).unwrap()].encode_utf16().count() as u32;
            assert!(hits.iter().any(|h| h.start == start
                && h.end == start + name.encode_utf16().count() as u32
                && h.kind == "person"
                && h.score >= 0.6));
        }
    }
}
