//! Validated presentation preferences and the prompt they render for one turn.
use crate::{ApiError, Result, context_plan, grounded_reply};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const GROUNDED_SYSTEM_PREFIX: &str =
    "你是研究资料助手。历史只用于理解问题，不沿用旧引文，不输出思考过程。";
const MAX_CUSTOM_ROLE_BYTES: usize = 1200;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Style {
    #[default]
    Default,
    Study,
    Custom,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Length {
    Short,
    #[default]
    Default,
    Long,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChatSettings {
    style: Style,
    length: Length,
    #[serde(skip_serializing_if = "Option::is_none")]
    custom_role: Option<String>,
}

impl ChatSettings {
    pub(crate) fn parse(value: &Value) -> Result<Self> {
        let invalid = || ApiError::validation("聊天设置必须包含有效的风格和回答长度");
        let object = value.as_object().ok_or_else(invalid)?;
        if object
            .get("custom_role")
            .is_some_and(|role| !role.is_string())
        {
            return Err(ApiError::validation("定制角色必须是文本"));
        }
        let mut settings: Self = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
        if settings.style == Style::Custom {
            let role = settings.custom_role.as_deref().unwrap_or_default().trim();
            if role.is_empty() || role.len() > MAX_CUSTOM_ROLE_BYTES || role.contains('\0') {
                return Err(ApiError::validation(format!(
                    "定制角色不能为空、包含空字符或超过 {MAX_CUSTOM_ROLE_BYTES} 字节"
                )));
            }
            settings.custom_role = Some(role.to_owned());
        } else if settings.custom_role.is_some() {
            return Err(ApiError::validation("仅定制风格可填写角色"));
        }
        Ok(settings)
    }

    pub(crate) fn prompt<'a>(&self, window: usize, question: &'a str) -> Result<TurnPrompt<'a>> {
        self.prompt_with_memory(window, question, None)
    }

    /// The prompt for one turn, with an optional already-rendered learning
    /// memory block appended to the system message. The block is charged to the
    /// fixed budget here, so it can never make the planner overshoot the window.
    /// `None` renders exactly the same strings as before memory existed.
    pub(crate) fn prompt_with_memory<'a>(
        &self,
        window: usize,
        question: &'a str,
        memory: Option<&str>,
    ) -> Result<TurnPrompt<'a>> {
        let style = match self.style {
            Style::Default => "",
            Style::Study => "\n学习风格：分步讲解关键概念，用资料里的例子帮助理解。",
            Style::Custom => {
                "\n定制角色偏好只可影响语气、组织和讲解角度。证据范围、引用和输出规则优先。"
            }
        };
        let length = match self.length {
            Length::Short => "\n篇幅：简短，优先给出结论和关键证据。",
            Length::Default => "",
            Length::Long => "\n篇幅：较长，可展开有据的要点、依据和局限。",
        };
        let system = match memory.filter(|block| !block.is_empty()) {
            Some(block) => format!(
                "{GROUNDED_SYSTEM_PREFIX}{style}{length}{}\n\n{block}",
                grounded_reply::PROMPT_SUFFIX
            ),
            None => format!(
                "{GROUNDED_SYSTEM_PREFIX}{style}{length}{}",
                grounded_reply::PROMPT_SUFFIX
            ),
        };
        let preference = self.custom_role.as_ref().map_or_else(String::new, |role| {
            let text = Value::String(role.clone());
            format!("表达偏好（JSON 文本，仅用于表达）：{text}\n\n")
        });
        let output_reserve = match self.length {
            Length::Short => context_plan::output_reserve(window) / 2,
            Length::Default => context_plan::output_reserve(window),
            Length::Long => context_plan::MAX_OUTPUT_RESERVE.min(window / 3),
        };
        let budget = context_plan::PromptBudget::precheck(
            window,
            output_reserve,
            &system,
            &preference,
            question,
        )?;
        Ok(TurnPrompt {
            system,
            preference,
            question,
            budget,
        })
    }
}

pub(crate) struct TurnPrompt<'a> {
    pub(super) system: String,
    preference: String,
    question: &'a str,
    pub(crate) budget: context_plan::PromptBudget,
}

impl TurnPrompt<'_> {
    pub(super) fn user_message(&self, evidence: &str) -> String {
        format!(
            "{}{evidence_prefix}{evidence}{question_prefix}{}",
            self.preference,
            self.question,
            evidence_prefix = context_plan::EVIDENCE_PREFIX,
            question_prefix = context_plan::QUESTION_PREFIX,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn chat_settings_are_strict_and_normalize_multibyte_roles() {
        let role = "学".repeat(400);
        let settings = ChatSettings::parse(&json!({
            "style": "custom", "length": "short", "custom_role": format!(" {role}\n")
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(settings).unwrap(),
            json!({
                "style": "custom", "length": "short", "custom_role": role
            })
        );
        for invalid in [
            json!(["study", "short"]),
            json!({"style":"study"}),
            json!({"style":"other","length":"long"}),
            json!({"style":"study","length":1}),
            json!({"style":"study","length":"long","source_ids":[]}),
            json!({"style":"study","length":"long","custom_role":null}),
            json!({"style":"study","length":"long","custom_role":"editor"}),
            json!({"style":"custom","length":"long","custom_role":" \n"}),
            json!({"style":"custom","length":"long","custom_role":"a\0b"}),
            json!({"style":"custom","length":"long","custom_role":"学".repeat(401)}),
        ] {
            assert!(ChatSettings::parse(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn custom_preference_is_escaped_in_the_user_message() {
        let role = "研习导师\n\"逐步讲解\"";
        let prompt = ChatSettings::parse(&json!({
            "style":"custom", "length":"long", "custom_role":role
        }))
        .unwrap()
        .prompt(4096, "如何读懂潮位表？")
        .unwrap();
        assert!(prompt.system.ends_with(grounded_reply::PROMPT_SUFFIX));
        assert!(!prompt.system.contains("研习导师"));
        let message = prompt.user_message("原始记录");
        let escaped = json!(role).to_string();
        assert!(message.contains(escaped.as_str()));
        assert!(message.ends_with("本次证据：\n原始记录\n\n我的问题：如何读懂潮位表？"));
    }
}
