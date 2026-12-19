pub mod frames;
pub mod server;

pub use frames::ServerFrame;
pub use server::RpcServer;

pub const RPC_MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

pub fn platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}