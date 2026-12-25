#![allow(dead_code)]

use std::path::PathBuf;

fn shared_dir() -> PathBuf {
    std::env::temp_dir().join(format!("pwr-test-user-{}", std::process::id()))
}

pub fn isolate_user_data() {
    if std::env::var_os("PIWRIGHT_RUST_USER_DATA").is_none() {
        std::env::set_var("PIWRIGHT_RUST_USER_DATA", shared_dir());
    }
}

pub fn restore_user_data() {
    std::env::set_var("PIWRIGHT_RUST_USER_DATA", shared_dir());
}
