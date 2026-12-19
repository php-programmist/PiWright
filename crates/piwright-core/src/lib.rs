use tokio::runtime::Builder;

pub fn boot_marker() -> &'static str {
    let _runtime_builder: Builder = Builder::new_multi_thread();
    "piwright-core"
}
