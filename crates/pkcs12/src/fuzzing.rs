use signature_kit_crypto::kdf::KdfBudget;

use crate::pfx::open_with_budget;
use crate::types::Password;

const FUZZ_KDF_WORK: u64 = 50_000;

#[inline]
pub fn pkcs12(data: &[u8]) {
    let (length, rest) = data
        .split_first()
        .map_or((0, data), |(&length, rest)| (usize::from(length), rest));
    let (secret, pfx) = rest.split_at_checked(length).unwrap_or((rest, &[]));
    let password = Password::new(&String::from_utf8_lossy(secret));
    drop(open_with_budget(
        pfx,
        &password,
        KdfBudget::new(FUZZ_KDF_WORK),
    ));
}
