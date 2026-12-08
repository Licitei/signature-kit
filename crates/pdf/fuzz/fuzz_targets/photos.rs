#![no_main]

use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _size = signature_kit_compose::decode_photo_for_fuzzing(data);
});
