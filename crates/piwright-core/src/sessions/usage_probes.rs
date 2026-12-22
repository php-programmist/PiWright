use serde_json::Value;

struct UsageProbe {
    providers: &'static [&'static str],
    command: &'static str,
    args: &'static str,
}

const USAGE_PROBES: &[UsageProbe] = &[UsageProbe {
    providers: &["xai", "xai-auth"],
    command: "xai-usage",
    args: "status on",
}];

pub fn usage_prompt_for(provider: Option<&str>, commands: &[Value]) -> Option<String> {
    let provider = provider.filter(|provider| !provider.is_empty())?;
    let probe = USAGE_PROBES.iter().find(|probe| probe.providers.contains(&provider))?;
    if !commands
        .iter()
        .any(|entry| entry.get("name").and_then(Value::as_str) == Some(probe.command))
    {
        return None;
    }
    Some(if probe.args.is_empty() {
        format!("/{}", probe.command)
    } else {
        format!("/{} {}", probe.command, probe.args)
    })
}

#[cfg(test)]
mod tests {
    use super::usage_prompt_for;
    use serde_json::json;

    fn xai_usage() -> Vec<serde_json::Value> {
        vec![json!({ "name": "xai-usage" })]
    }

    #[test]
    fn probes_xai_providers() {
        assert_eq!(usage_prompt_for(Some("xai"), &xai_usage()).as_deref(), Some("/xai-usage status on"));
        assert_eq!(usage_prompt_for(Some("xai-auth"), &xai_usage()).as_deref(), Some("/xai-usage status on"));
    }

    #[test]
    fn quiet_for_other_providers() {
        assert_eq!(usage_prompt_for(Some("openai"), &xai_usage()), None);
        assert_eq!(usage_prompt_for(Some("p"), &xai_usage()), None);
    }

    #[test]
    fn quiet_without_command() {
        assert_eq!(usage_prompt_for(Some("xai"), &[]), None);
        assert_eq!(usage_prompt_for(Some("xai"), &[json!({ "name": "other" })]), None);
    }

    #[test]
    fn quiet_without_provider() {
        assert_eq!(usage_prompt_for(None, &xai_usage()), None);
        assert_eq!(usage_prompt_for(Some(""), &xai_usage()), None);
    }
}
