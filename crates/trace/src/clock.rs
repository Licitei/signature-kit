#[cfg(target_arch = "wasm32")]
#[expect(
    unsafe_code,
    reason = "the host clock is a WebAssembly import declared in an extern block"
)]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    safe fn sk_trace_now() -> u64;
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn now() -> u64 {
    sk_trace_now()
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn now() -> u64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    let elapsed = ORIGIN.get_or_init(Instant::now).elapsed().as_nanos();
    u64::try_from(elapsed).unwrap_or(u64::MAX).saturating_add(1)
}
