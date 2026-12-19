#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    println!("{}", piwright_core::boot_marker());
    let server = piwright_core::RpcServer::start().expect("rpc server failed");
    let bootstrap = server.bootstrap_script();
    tauri::Builder::default()
        .manage(server)
        .setup(move |app| {
            let url = if cfg!(debug_assertions) {
                tauri::WebviewUrl::External("http://127.0.0.1:1420".try_into().expect("dev url"))
            } else {
                tauri::WebviewUrl::App("index.html".into())
            };
            tauri::WebviewWindowBuilder::new(app, "main", url)
                .title("PiWright")
                .inner_size(1200.0, 800.0)
                .focused(false)
                .initialization_script(&bootstrap)
                .build()
                .expect("main window failed");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri app failed");
}