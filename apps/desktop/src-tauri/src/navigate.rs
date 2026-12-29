//! The typed hand-off from the tray, menu or quick panel to the main window (event `pin://navigate`).
//! Mirrors `Navigation` in apps/web/src/quick/handoff.ts.
use crate::model::{identifier, Result};
use serde::{Deserialize, Serialize};

pub const EVENT: &str = "pin://navigate";
const SECTIONS: [&str; 4] = ["chat", "documents", "apps", "agents"];
pub const MAX_PROMPT: usize = 12_000;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Navigate {
    pub section: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

impl Navigate {
    pub fn to(section: &str) -> Self {
        Self {
            section: section.into(),
            conversation_id: None,
            prompt: None,
        }
    }
    pub fn validate(&self) -> Result<()> {
        if !SECTIONS.contains(&self.section.as_str()) {
            return Err("Unknown section".into());
        }
        if let Some(id) = &self.conversation_id {
            identifier(id)?;
        }
        if self
            .prompt
            .as_ref()
            .is_some_and(|prompt| prompt.chars().count() > MAX_PROMPT)
        {
            return Err("Prompt is too long".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_four_sections() {
        for section in SECTIONS {
            assert!(Navigate::to(section).validate().is_ok());
        }
    }
    #[test]
    fn rejects_unknown_sections_and_bad_ids() {
        assert!(Navigate::to("admin").validate().is_err());
        let mut nav = Navigate::to("chat");
        nav.conversation_id = Some("../x".into());
        assert!(nav.validate().is_err());
        nav.conversation_id = Some("0b1f-22".into());
        assert!(nav.validate().is_ok());
    }
    #[test]
    fn limits_the_prompt_and_the_wire_shape() {
        let mut nav = Navigate::to("documents");
        nav.prompt = Some("x".repeat(MAX_PROMPT + 1));
        assert!(nav.validate().is_err());
        let parsed: Navigate = serde_json::from_str(r#"{"section":"apps","prompt":"hi"}"#).unwrap();
        assert_eq!(parsed.prompt.as_deref(), Some("hi"));
        assert!(serde_json::from_str::<Navigate>(r#"{"section":"apps","extra":1}"#).is_err());
        assert_eq!(
            serde_json::to_string(&Navigate::to("chat")).unwrap(),
            r#"{"section":"chat"}"#
        );
    }
}
