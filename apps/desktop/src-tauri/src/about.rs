//! Facts for Settings > About. Signing is a build-time statement: local builds are ad hoc signed, not notarized.
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct About {
    version: &'static str,
    signing: &'static str,
}

fn signing() -> &'static str {
    option_env!("PIN_SIGNING_STATUS").unwrap_or("Ad-hoc signed, not notarized")
}

#[tauri::command]
pub fn about_info(window: tauri::WebviewWindow) -> Result<About, String> {
    if !["main", "settings"].contains(&window.label()) {
        return Err("This window cannot do that".into());
    }
    Ok(About {
        version: env!("CARGO_PKG_VERSION"),
        signing: signing(),
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn local_builds_report_ad_hoc_signing() {
        assert!(
            super::signing().contains("not notarized")
                || option_env!("PIN_SIGNING_STATUS").is_some()
        );
    }
}
