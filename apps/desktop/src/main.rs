#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    println!("{}", piwright_core::boot_marker());
    tauri::Builder::default().run(tauri::generate_context!()).expect("tauri app failed");
}
