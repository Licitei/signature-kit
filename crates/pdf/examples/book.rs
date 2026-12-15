#![expect(
    unused_crate_dependencies,
    reason = "the native benchmark exercises only the public PDF extraction API"
)]
use signature_kit_trace as _;

use core::time::Duration;
use signature_kit_pdf_core::book::{Phase, write_markdown};
use signature_kit_pdf_core::inspection::text_limits;
use std::env;
use std::fs;
use std::io::{self, Write as _};
use std::time::Instant;

struct Profile {
    decode: Duration,
    extract: Duration,
    layout: Duration,
    markdown: Duration,
    open: Duration,
    phase: Phase,
    started: Instant,
    tree: Duration,
}

impl Profile {
    fn advance(&mut self, next: Phase) {
        let now = Instant::now();
        let elapsed = now.duration_since(self.started);
        let slot = match self.phase {
            Phase::Decode => Some(&mut self.decode),
            Phase::Extract => Some(&mut self.extract),
            Phase::Layout => Some(&mut self.layout),
            Phase::Markdown => Some(&mut self.markdown),
            Phase::Open => Some(&mut self.open),
            Phase::PageTree => Some(&mut self.tree),
            _ => None,
        };
        if let Some(total) = slot {
            *total = total.saturating_add(elapsed);
        }
        self.started = now;
        self.phase = next;
    }
}

fn proc_value(path: &str, prefix: &str) -> Option<u64> {
    let contents = fs::read_to_string(path).ok()?;
    contents.lines().find_map(|line| {
        line.strip_prefix(prefix)?
            .split_ascii_whitespace()
            .next()?
            .parse::<u64>()
            .ok()
    })
}

fn millis(value: Duration) -> f64 {
    value.as_secs_f64() * 1000.0
}

fn main() -> io::Result<()> {
    let file = env::args_os()
        .nth(1)
        .ok_or_else(|| io::Error::other("expected a local PDF path"))?;
    let cpu_start = proc_value("/proc/thread-self/schedstat", "").unwrap_or_default();
    let start = Instant::now();
    let pdf = fs::read(file)?;
    let mut markdown = String::new();
    let mut profile = Profile {
        phase: Phase::Open,
        started: Instant::now(),
        decode: Duration::ZERO,
        extract: Duration::ZERO,
        layout: Duration::ZERO,
        markdown: Duration::ZERO,
        open: Duration::ZERO,
        tree: Duration::ZERO,
    };
    let (pages, nonempty) = write_markdown(
        &pdf,
        None,
        &text_limits(),
        |piece| {
            markdown.push_str(piece);
            Ok(())
        },
        |phase| profile.advance(phase),
    )
    .map_err(|failure| io::Error::other(failure.reason))?;
    profile.advance(Phase::Markdown);
    let wall = millis(start.elapsed());
    let cpu = proc_value("/proc/thread-self/schedstat", "").unwrap_or_default();
    let cpu_ms = millis(Duration::from_nanos(cpu.saturating_sub(cpu_start)));
    let peak = proc_value("/proc/self/status", "VmHWM:").unwrap_or_default();
    let output = io::stdout().lock();
    let mut stderr = io::stderr().lock();
    let empty = pages.saturating_sub(nonempty);
    writeln!(
        stderr,
        concat!(
            "{{\"pages\":{},\"emptyPages\":{},\"wallMs\":{},\"cpuMs\":{},\"peakRssKiB\":{},",
            "\"wasmBytes\":0,\"uploadMs\":0,\"downloadMs\":0,",
            "\"openMs\":{},\"pageTreeMs\":{},\"decodeMs\":{},\"extractMs\":{},",
            "\"layoutMs\":{},\"markdownMs\":{}}}"
        ),
        pages,
        empty,
        wall,
        cpu_ms,
        peak,
        millis(profile.open),
        millis(profile.tree),
        millis(profile.decode),
        millis(profile.extract),
        millis(profile.layout),
        millis(profile.markdown),
    )?;
    let mut writer = io::BufWriter::new(output);
    writer.write_all(markdown.as_bytes())?;
    writer.flush()
}
