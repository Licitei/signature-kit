use signature_kit_crypto as _;
use signature_kit_der as _;

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use signature_kit_pkcs12::{Password, open};

    const ECPF: &[u8] = include_bytes!("../../../tooling/testing/fixtures/local/ecpf.p12");
    const FERMAT: &[u8] = include_bytes!(
        "../../../packages/engine/__tests__/certificates/fixtures/lacuna-fermat.pfx"
    );
    const RUNS: u32 = 50;

    fn average_micros(pfx: &[u8], password: &str) -> u128 {
        let secret = Password::new(password);
        drop(open(pfx, &secret).unwrap());
        let started = Instant::now();
        for _ in 0..RUNS {
            drop(open(pfx, &secret).unwrap());
        }
        started
            .elapsed()
            .as_micros()
            .checked_div(u128::from(RUNS))
            .unwrap()
    }

    #[test]
    #[ignore = "timing report: cargo test --release -p signature-kit-pkcs12 --test timing -- --ignored --nocapture"]
    #[expect(
        clippy::print_stderr,
        reason = "the timing report is the output of this ignored test"
    )]
    fn reports_open_timings() {
        let ecpf = average_micros(ECPF, "changeit");
        let fermat = average_micros(FERMAT, "1234");
        eprintln!("ecpf.p12 open: {ecpf} us (mean of {RUNS})");
        eprintln!("lacuna-fermat.pfx open: {fermat} us (mean of {RUNS})");
    }
}
