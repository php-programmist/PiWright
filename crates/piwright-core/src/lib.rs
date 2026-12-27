#![recursion_limit = "256"]

use tokio::runtime::Builder;

pub mod attachments;
pub mod changelog;
pub mod db;
pub mod deploy;
pub(crate) mod extensions;
pub mod files;
pub mod host_dirs;
pub mod notify;
pub mod provider_extensions;
pub mod git;
pub mod gitlab;
pub mod headless;
pub mod http_client;
pub mod kanban;
pub mod mcp;
pub mod models;
pub mod pi;
pub mod project_fs;
pub mod remote;
pub mod rpc;
pub mod secrets;
pub(crate) mod sessions;
pub(crate) mod stats;
pub mod settings;
pub mod shell;
pub mod ssh;
pub mod terminal;
pub mod trust;
pub mod updates;
pub(crate) mod win_spawn;
pub mod window_state;

pub use rpc::{platform, RpcServer, ServerFrame, RPC_MAX_MESSAGE_BYTES};
pub use shell::{run_save_dialog, ShellHost};
pub use window_state::{
    load, sanitize, save, user_data_dir, user_data_dir_from, WindowState, WorkArea, STATE_FILE,
};

pub fn boot_marker() -> &'static str {
    let _runtime_builder: Builder = Builder::new_multi_thread();
    "piwright-core"
}
