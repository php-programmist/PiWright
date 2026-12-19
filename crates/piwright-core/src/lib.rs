use tokio::runtime::Builder;

pub mod rpc;

pub use rpc::{platform, RpcServer, ServerFrame, RPC_MAX_MESSAGE_BYTES};

pub fn boot_marker() -> &'static str {
    let _runtime_builder: Builder = Builder::new_multi_thread();
    "piwright-core"
}