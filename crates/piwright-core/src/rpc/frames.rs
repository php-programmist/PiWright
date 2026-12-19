use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ServerFrame {
    Hello { platform: &'static str, version: &'static str },
    #[serde(rename = "result")]
    Result {
        id: u64,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Error { error: String },
    Event { channel: String, value: Value },
}

#[derive(Debug, Deserialize)]
pub struct ClientFrame {
    pub t: String,
    pub id: u64,
    pub channel: String,
    #[serde(default)]
    pub args: Vec<Value>,
}