//! Manual harness: serves ui/dist over the remote (phone) server with pi_fake as the
//! pi backend, then holds the process so an external CDP script can drive the phone page.
//! Windows-only (fixed scratch paths); the CDP driver lives outside the repo.
//! Run: cargo test -p piwright-core --test remote_e2e -- --ignored --nocapture -j 1
use std::path::PathBuf;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use piwright_core::RpcServer;
use serde_json::{json, Value};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn dir(path: &str) -> PathBuf {
    let path = PathBuf::from(path);
    std::fs::remove_dir_all(&path).ok();
    std::fs::create_dir_all(&path).expect("dir");
    path
}

async fn next_frame(socket: &mut Socket) -> Value {
    match socket.next().await {
        Some(Ok(Message::Text(text))) => serde_json::from_str(text.as_str()).expect("json"),
        other => panic!("unexpected frame: {other:?}"),
    }
}

async fn rpc_status(socket: &mut Socket, id: u64) -> Value {
    let frame = json!({ "t": "invoke", "id": id, "channel": "remote:status", "args": [] });
    socket.send(Message::text(frame.to_string())).await.expect("send");
    socket.flush().await.expect("flush");
    loop {
        let frame = next_frame(socket).await;
        if frame["t"] == json!("result") && frame["id"] == json!(id) {
            return frame["value"].clone();
        }
    }
}

#[tokio::test]
#[ignore = "manual: drives ui/dist in headless Chrome over CDP"]
async fn phone_loop_send_e2e_server() {
    let root = dir("D:\\tmp\\pwr-e2e");
    let project = dir("D:\\tmp\\pwr-e2e\\project");
    let user = dir("D:\\tmp\\pwr-e2e\\user");
    let session_file = project.join("fake.jsonl");
    std::fs::write(&session_file, "").unwrap();

    let port: u16 = std::env::var("PIWRIGHT_E2E_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(7891);

    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &user);
    std::env::set_var("PIWRIGHT_PI_BIN", env!("CARGO_BIN_EXE_pi_fake"));
    std::env::set_var("PIWRIGHT_PI_ARGS", "--rpc");
    std::env::set_var("PIWRIGHT_FAKE_SESSION", &session_file);
    std::env::set_var("PIWRIGHT_FAKE_LOG", user.join("pi.log"));

    std::fs::write(
        user.join("settings.json"),
        serde_json::to_string(&json!({
            "language": "en",
            "loopsEnabled": true,
            "selectorPlacement": "top",
            "projects": [{ "kind": "native", "dir": project.to_string_lossy() }],
            "notifications": {
                "sounds": { "completion": "", "await": "", "error": "", "pipelineSuccess": "", "pipelineFailure": "" },
                "telegram": { "chatId": "", "events": { "turnEnd": true, "permission": true, "question": true, "error": true, "loopEnd": false } },
                "remote": { "enabled": true, "port": port, "staticPin": "123456" }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let server = RpcServer::start().expect("start");
    server.set_static_root(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist"));

    let mut rpc = connect_async(server.client_url()).await.expect("rpc").0;
    next_frame(&mut rpc).await;
    let mut running = Value::Null;
    for _ in 0..50 {
        running = rpc_status(&mut rpc, 1).await;
        if running["running"] == json!(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(running["running"], json!(true), "remote server must bind: {running}");

    std::fs::write(root.join("port.txt"), port.to_string()).expect("port file");
    println!("E2E_READY http://127.0.0.1:{port} user={}", user.display());

    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}
