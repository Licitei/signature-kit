#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    signature_kit_pkcs12::fuzzing::pkcs12(data);
});
