#![expect(
    unsafe_code,
    reason = "the trace recorder is exported across the WebAssembly C ABI"
)]

#[unsafe(no_mangle)]
pub(crate) extern "C" fn sk_trace_enable(level: u32) {
    signature_kit_trace::set_level(u8::try_from(level).unwrap_or(u8::MAX));
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn sk_trace_drain() -> *const u8 {
    signature_kit_trace::drain()
}
