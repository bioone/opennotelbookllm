use super::{ACTIVE_JOB, Dispatch, reserve};
use crate::{AppState, Result, context_plan, now, providers};
use rusqlite::params;
use serde_json::Value;

pub(crate) struct Meter {
    seq: i64,
    input_estimate: Option<usize>,
    reported_input: Option<u32>,
    reported_output: Option<u32>,
}

pub(crate) async fn reserve_chat(
    state: &AppState,
    provider: &providers::ProviderSnapshot,
    system: &str,
    messages: &[Value],
    output_limit: usize,
) -> Result<Option<Meter>> {
    let Ok(job) = ACTIVE_JOB.try_with(Clone::clone) else {
        return Ok(None);
    };
    let kind = provider["kind"].as_str().unwrap_or_default();
    let configured = provider["source_chat_context_tokens"].as_u64();
    let dispatch = Dispatch {
        capability: "chat",
        kind: kind.to_owned(),
        model: provider["chat_model"].as_str().map(str::to_owned),
        window: Some(context_plan::window(configured, kind)),
        window_source: Some(if configured.is_some() {
            "configured"
        } else {
            "default"
        }),
        output_limit: Some(output_limit),
        input_characters: None,
    };
    // Use the same conservative UTF-8 byte convention as context_plan.
    let bytes = system.len()
        + (1 + messages.len()) * context_plan::MESSAGE_FRAMING
        + messages
            .iter()
            .filter_map(|m| m["content"].as_str())
            .map(str::len)
            .sum::<usize>();
    Ok(Some(Meter {
        seq: reserve(state, job, dispatch).await?,
        input_estimate: Some(bytes),
        reported_input: None,
        reported_output: None,
    }))
}

pub(crate) async fn reserve_search(state: &AppState) -> Result<Option<Meter>> {
    let Ok(job) = ACTIVE_JOB.try_with(Clone::clone) else {
        return Ok(None);
    };
    let dispatch = Dispatch {
        capability: "search",
        kind: providers::SEARCH_PROVIDER_KIND.to_owned(),
        model: None,
        window: None,
        window_source: None,
        output_limit: None,
        input_characters: None,
    };
    Ok(Some(Meter {
        seq: reserve(state, job, dispatch).await?,
        input_estimate: None,
        reported_input: None,
        reported_output: None,
    }))
}

pub(crate) async fn reserve_media(
    state: &AppState,
    provider: &providers::ProviderSnapshot,
    capability: &'static str,
    model: &str,
    output_limit: Option<usize>,
    characters: Option<usize>,
) -> Result<Option<Meter>> {
    let Ok(job) = ACTIVE_JOB.try_with(Clone::clone) else {
        return Ok(None);
    };
    let dispatch = Dispatch {
        capability,
        kind: provider["kind"].as_str().unwrap_or_default().to_owned(),
        model: Some(model.to_owned()),
        window: None,
        window_source: None,
        output_limit,
        input_characters: characters,
    };
    Ok(Some(Meter {
        seq: reserve(state, job, dispatch).await?,
        // Raw audio, pixels and encoded media cannot be estimated as text.
        input_estimate: None,
        reported_input: None,
        reported_output: None,
    }))
}

fn token_count(value: &Value) -> Option<u32> {
    value.as_u64()?.try_into().ok()
}

impl Meter {
    // Capture only counters, even on a provider reply with unusable content.
    pub(crate) fn observe(&mut self, kind: &str, body: &Value) {
        let usage = &body["usage"];
        let (input, output) = match kind {
            "anthropic" => (&usage["input_tokens"], &usage["output_tokens"]),
            "gemini" if body["usageMetadata"].is_object() => (
                &body["usageMetadata"]["promptTokenCount"],
                &body["usageMetadata"]["candidatesTokenCount"],
            ),
            "gemini" => (&usage["total_input_tokens"], &usage["total_output_tokens"]),
            "ollama" => (&body["prompt_eval_count"], &body["eval_count"]),
            _ => (&usage["prompt_tokens"], &usage["completion_tokens"]),
        };
        self.reported_input = token_count(input);
        self.reported_output = token_count(output);
    }

    pub(crate) async fn finish(
        self,
        state: &AppState,
        success: bool,
        output_bytes: Option<usize>,
    ) -> Result<()> {
        // No reply means no reliable output estimate, even though a request
        // was dispatched. Never impute a zero price or an empty completion.
        let status = if success { "completed" } else { "failed" };
        let input = self
            .reported_input
            .map(|n| n as usize)
            .or(self.input_estimate.filter(|_| success));
        let output = self.reported_output.map(|n| n as usize).or(output_bytes);
        let estimated_in = input.is_some() && self.reported_input.is_none();
        let estimated_out = output.is_some() && self.reported_output.is_none();
        state
            .db(move |db| {
                db.execute(
                    "UPDATE research_usage SET status=?1,input_tokens=?2,output_tokens=?3,
                   input_estimated=?4,output_estimated=?5,finished_at=?6 WHERE seq=?7",
                    params![
                        status,
                        input.map(|n| n as i64),
                        output.map(|n| n as i64),
                        estimated_in,
                        estimated_out,
                        now(),
                        self.seq
                    ],
                )?;
                Ok(())
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn known_usage_fields_are_provider_specific_and_bad_counts_are_missing() {
        let mut meter = Meter {
            seq: 1,
            input_estimate: None,
            reported_input: None,
            reported_output: None,
        };
        for (kind, payload) in [
            (
                "openai",
                json!({"usage":{"prompt_tokens":15,"completion_tokens":8}}),
            ),
            (
                "anthropic",
                json!({"usage":{"input_tokens":15,"output_tokens":8}}),
            ),
            (
                "gemini",
                json!({"usageMetadata":{"promptTokenCount":15,"candidatesTokenCount":8}}),
            ),
            ("ollama", json!({"prompt_eval_count":15,"eval_count":8})),
        ] {
            meter.observe(kind, &payload);
            assert_eq!(
                (meter.reported_input, meter.reported_output),
                (Some(15), Some(8))
            );
        }
        meter.observe(
            "openai",
            &json!({"usage":{"prompt_tokens":-1,"completion_tokens":"none"}}),
        );
        assert_eq!((meter.reported_input, meter.reported_output), (None, None));
    }
}
