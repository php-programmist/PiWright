//! Run: cargo test -p piwright-core --test timer_smoke -- --ignored --nocapture -j 1

use piwright_core::RpcServer;
use serde_json::json;
use std::net::IpAddr;
use std::path::PathBuf;
use std::time::Duration;

#[tokio::test]
#[ignore = "manual: drives ui/dist in headless Chrome over CDP"]
async fn timer_smoke_server() {
    let root = PathBuf::from("D:\\tmp\\pwr-timer-smoke");
    let project = root.join("project");
    let user = root.join("user");
    std::fs::remove_dir_all(&root).ok();
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&user).unwrap();
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();

    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", &session_file);
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));

    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({
            "language": "en",
            "projects": [{ "kind": "native", "dir": project.to_string_lossy() }],
            "notifications": {
                "sounds": { "completion": "", "await": "", "error": "", "pipelineSuccess": "", "pipelineFailure": "" },
                "telegram": { "chatId": "", "events": { "turnEnd": true, "permission": true, "question": true, "error": true, "loopEnd": false } },
                "remote": { "enabled": false, "port": 0, "staticPin": "" }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let port: u16 = std::env::var("PIWRIGHT_SMOKE_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(7893);
    let server = RpcServer::start_headless(IpAddr::from([127, 0, 0, 1]), port).expect("start");
    server.set_static_root(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist"));
    std::fs::write(root.join("url.txt"), server.headless_url()).expect("url file");
    println!("SMOKE_URL {}", server.headless_url());
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}
