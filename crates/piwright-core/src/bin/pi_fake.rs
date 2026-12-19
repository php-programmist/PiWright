use serde_json::{json, Value};

fn main() {
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).expect("request line");
    let raw = line
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .to_string();
    let request: Value = serde_json::from_str(&raw).expect("request json");
    let response = json!({
        "type": "response",
        "command": request["type"],
        "success": true,
        "id": request["id"],
        "data": { "saw": raw }
    });
    println!("{response}");
}
