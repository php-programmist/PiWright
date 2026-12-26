pub fn run(args: &[String]) -> ! {
    let parsed = piwright_core::headless::parse_args(args).unwrap_or_else(|error| fail(&error));
    let host = piwright_core::headless::loopback_addr(&parsed.bind_host).unwrap_or_else(|error| fail(&error));
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", &parsed.user_data);
    let server = piwright_core::RpcServer::start_headless(host, parsed.port)
        .unwrap_or_else(|error| fail(&format!("headless server failed: {error}")));
    publish_ui(&server);
    println!("PiWright headless: {}", server.headless_url());
    loop {
        std::thread::park();
    }
}

fn fail(message: &str) -> ! {
    eprintln!("{message}");
    std::process::exit(2);
}

fn publish_ui(server: &piwright_core::RpcServer) {
    if let Some(dir) = piwright_core::headless::env_ui_dist() {
        server.set_static_root(dir);
        return;
    }
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    for (key, bytes) in context.assets.iter() {
        files.push((key.into_owned(), bytes.into_owned()));
    }
    if files.is_empty() {
        return;
    }
    let root = piwright_core::user_data_dir().join("remote-ui");
    let view: Vec<(&str, &[u8])> = files.iter().map(|(key, bytes)| (key.as_str(), bytes.as_slice())).collect();
    match super::install_remote_ui(&root, &view) {
        Ok(()) => server.set_static_root(root),
        Err(error) => eprintln!("headless ui extract failed: {error}"),
    }
}
