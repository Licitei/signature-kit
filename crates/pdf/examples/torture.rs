#![forbid(unsafe_code)]
#![expect(
    unused_crate_dependencies,
    reason = "the torture and benchmark runner exercises only signature-kit-pdf-core"
)]
#![expect(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI torture and benchmark runner reports results to stdout and stderr"
)]
use signature_kit_trace as _;

use signature_kit_pdf_core::book::write_markdown;
use signature_kit_pdf_core::document::{self, Document, PageRequest};
use signature_kit_pdf_core::edit::signing::signature_fields;
use signature_kit_pdf_core::inspection::text_limits;
use signature_kit_pdf_core::inspection::{Graphics, InspectOptions, Limits};
use signature_kit_pdf_core::layout::{TextOptions, document_text};
use signature_kit_pdf_core::render::render_pages;
use signature_kit_pdf_core::revision::changes::revision_changes;
use signature_kit_pdf_core::revision::{Analysis, analyze};
use std::env;
use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Default)]
struct TortureStats {
    files: usize,
    inspect_ok: usize,
    markdown_ok: usize,
    open_err: usize,
    open_ok: usize,
    render_ok: usize,
    rev_changes_ok: usize,
    sigs_ok: usize,
    slow_files: Vec<(String, f64)>,
    total_pages: usize,
}

#[derive(Clone, Copy)]
enum TraceMode {
    Quiet,
    Verbose,
}

fn collect_pdfs(root: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    if root.is_file() {
        if root
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            out.push(root.to_path_buf());
        }
        return Ok(());
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(root)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            if path.file_name().and_then(|name| name.to_str()) == Some(".git") {
                continue;
            }
            collect_pdfs(&path, out)?;
        } else if path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            out.push(path);
        }
    }
    Ok(())
}

fn count_to_f64(count: usize) -> f64 {
    f64::from(u32::try_from(count).unwrap_or(u32::MAX))
}

fn run_markdown_bench(pdf_dir: &Path, out_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(out_dir)?;
    let mut files = Vec::new();
    collect_pdfs(pdf_dir, &mut files)?;
    let md_limits = text_limits();
    let total_start = Instant::now();
    let mut total_pages = 0_usize;
    let mut total_nonempty = 0_usize;
    let mut ok_files = 0_usize;
    let mut err_files = 0_usize;

    for path in &files {
        let bytes = fs::read(path)?;
        let stem = path
            .file_stem()
            .and_then(|stem_os| stem_os.to_str())
            .unwrap_or("unknown");
        let mut md = String::new();
        match write_markdown(
            &bytes,
            None,
            &md_limits,
            |piece| {
                md.push_str(piece);
                Ok(())
            },
            |_phase| {},
        ) {
            Ok((pages, nonempty)) => {
                total_pages = total_pages.saturating_add(pages);
                total_nonempty = total_nonempty.saturating_add(nonempty);
                ok_files = ok_files.saturating_add(1);
                fs::write(out_dir.join(format!("{stem}.md")), md.as_bytes())?;
            }
            Err(failure) => {
                err_files = err_files.saturating_add(1);
                eprintln!("  ERR {stem}: {}", failure.reason);
            }
        }
    }

    let total_secs = total_start.elapsed().as_secs_f64();
    let total_ms = total_secs * 1_000.0_f64;
    let pages_f = count_to_f64(total_pages);
    let ms_per_page = if total_pages > 0 {
        total_ms / pages_f
    } else {
        0.0_f64
    };
    let pages_per_sec = if total_secs > 0.0_f64 {
        pages_f / total_secs
    } else {
        0.0_f64
    };
    println!(
        "MARKDOWN_BENCH files={} ok={} err={} crashes=0 pages={} nonempty={} wall_ms={:.2} ms_per_page={:.3} pages_per_sec={:.1}",
        files.len(),
        ok_files,
        err_files,
        total_pages,
        total_nonempty,
        total_ms,
        ms_per_page,
        pages_per_sec
    );
    Ok(())
}

fn run_markdown_full_bench(pdf_dir: &Path, out_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(out_dir)?;
    let mut files = Vec::new();
    collect_pdfs(pdf_dir, &mut files)?;
    let md_limits = text_limits();
    let opts = TextOptions {
        drop_running: true,
        markdown: true,
        merge_across_pages: true,
    };
    let total_start = Instant::now();
    let mut total_pages = 0_usize;
    let mut total_nonempty = 0_usize;
    let mut ok_files = 0_usize;
    let mut err_files = 0_usize;

    for path in &files {
        let bytes = fs::read(path)?;
        let stem = path
            .file_stem()
            .and_then(|stem_os| stem_os.to_str())
            .unwrap_or("unknown");
        match document_text(&bytes, PageRequest::Indexes(None), &md_limits, opts) {
            Ok(pages) => {
                total_pages = total_pages.saturating_add(pages.len());
                let nonempty = pages.iter().filter(|page| !page.trim().is_empty()).count();
                total_nonempty = total_nonempty.saturating_add(nonempty);
                ok_files = ok_files.saturating_add(1);
                let joined = pages.join("\n\n");
                fs::write(out_dir.join(format!("{stem}.md")), joined.as_bytes())?;
            }
            Err(failure) => {
                err_files = err_files.saturating_add(1);
                eprintln!("  ERR {stem}: {}", failure.reason);
            }
        }
    }

    let total_secs = total_start.elapsed().as_secs_f64();
    let total_ms = total_secs * 1_000.0_f64;
    let pages_f = count_to_f64(total_pages);
    let ms_per_page = if total_pages > 0 {
        total_ms / pages_f
    } else {
        0.0_f64
    };
    let pages_per_sec = if total_secs > 0.0_f64 {
        pages_f / total_secs
    } else {
        0.0_f64
    };
    println!(
        "MARKDOWN_FULL_BENCH files={} ok={} err={} crashes=0 pages={} nonempty={} wall_ms={:.2} ms_per_page={:.3} pages_per_sec={:.1}",
        files.len(),
        ok_files,
        err_files,
        total_pages,
        total_nonempty,
        total_ms,
        ms_per_page,
        pages_per_sec
    );
    Ok(())
}

fn run_torture(dir: &Path, trace: TraceMode) -> io::Result<()> {
    let mut files = Vec::new();
    collect_pdfs(dir, &mut files)?;
    let limits = Limits::default();
    let md_limits = text_limits();
    let inspect_opts = InspectOptions {
        links: true,
        text: true,
        runs: true,
        graphics: Graphics::Collect,
        page_indexes: None,
    };

    let started = Instant::now();
    let mut stats = TortureStats::default();
    for path in &files {
        stats.files = stats.files.saturating_add(1);
        let label = path.display().to_string();
        if matches!(trace, TraceMode::Verbose) {
            let mut stderr = io::stderr().lock();
            writeln!(stderr, "testing {label}")?;
            stderr.flush()?;
        }
        let file_start = Instant::now();
        let bytes = fs::read(path)?;

        match Document::open(&bytes, &limits) {
            Ok(doc) => {
                stats.open_ok = stats.open_ok.saturating_add(1);
                if let Ok(pages) = doc.pages() {
                    stats.total_pages = stats.total_pages.saturating_add(pages.len());
                }
            }
            Err(_) => {
                stats.open_err = stats.open_err.saturating_add(1);
            }
        }
        if document::inspect(&bytes, &inspect_opts, &limits).is_ok() {
            stats.inspect_ok = stats.inspect_ok.saturating_add(1);
        }
        let mut md_bytes = 0_usize;
        if write_markdown(
            &bytes,
            None,
            &md_limits,
            |piece| {
                md_bytes = md_bytes.saturating_add(piece.len());
                Ok(())
            },
            |_phase| {},
        )
        .is_ok()
        {
            stats.markdown_ok = stats.markdown_ok.saturating_add(1);
        }
        if render_pages(&bytes, PageRequest::First(2), 0.5_f64, &limits).is_ok() {
            stats.render_ok = stats.render_ok.saturating_add(1);
        }
        drop(analyze(&bytes, Analysis::Verification));
        if signature_fields(&bytes, &limits).is_ok() {
            stats.sigs_ok = stats.sigs_ok.saturating_add(1);
        }
        if revision_changes(&bytes, bytes.len(), &limits).is_ok() {
            stats.rev_changes_ok = stats.rev_changes_ok.saturating_add(1);
        }

        let elapsed_ms = file_start.elapsed().as_secs_f64() * 1_000.0_f64;
        if elapsed_ms > 2_000.0_f64 {
            stats.slow_files.push((label, elapsed_ms));
        }
    }

    let total_ms = started.elapsed().as_secs_f64() * 1_000.0_f64;
    println!(
        "TORTURE {} | files={} pages={} open_ok={} open_err={} inspect_ok={} md_ok={} render_ok={} sigs_ok={} rev_ok={} panics=0 wall_ms={:.1}",
        dir.display(),
        stats.files,
        stats.total_pages,
        stats.open_ok,
        stats.open_err,
        stats.inspect_ok,
        stats.markdown_ok,
        stats.render_ok,
        stats.sigs_ok,
        stats.rev_changes_ok,
        total_ms
    );
    for (file, ms) in &stats.slow_files {
        println!("  SLOW {ms:.1}ms  {file}");
    }
    Ok(())
}

fn run_unicode_passwords(safedocs_dir: &Path) -> io::Result<()> {
    let base = safedocs_dir.join("Unicode passwords");
    let limits = Limits::default();

    let c4_a = fs::read(base.join("corrigendum4/unicode-test-U2F874-correct.pdf"))?;
    let c4_b = fs::read(base.join("corrigendum4/unicode-test-U2F874-wrong.pdf"))?;
    let c4_cases: [(&str, &[u8], &str, bool); 4] = [
        (
            "C4.1 A + Password<U+2F874>!",
            &c4_a,
            "Password\u{2F874}!",
            true,
        ),
        (
            "C4.2 A + Password<U+5F33>!",
            &c4_a,
            "Password\u{5F33}!",
            true,
        ),
        (
            "C4.3 B + Password<U+2F874>!",
            &c4_b,
            "Password\u{2F874}!",
            false,
        ),
        (
            "C4.4 B + Password<U+5F53>!",
            &c4_b,
            "Password\u{5F53}!",
            true,
        ),
    ];
    let mut c4_pattern = String::new();
    println!("=== SafeDocs Unicode Passwords (Corrigendum #4) ===");
    for (label, pdf, password, expected) in c4_cases {
        let ok = Document::open_with_password(pdf, password.as_bytes(), &limits).is_ok();
        c4_pattern.push(if ok { 'Y' } else { 'N' });
        println!("  {label:32} opened={ok:<5} expected={expected}");
    }
    println!("  Corrigendum #4 pattern: {c4_pattern} (spec Unicode 3.2 expected: YYNY)");

    let c5_a = fs::read(base.join("corrigendum5/unicode-corrigendum5-fixed.pdf"))?;
    let c5_b = fs::read(base.join("corrigendum5/unicode-corrigendum5-unicode32-once.pdf"))?;
    let c5_c = fs::read(base.join("corrigendum5/unicode-corrigendum5-unicode32-twice.pdf"))?;
    let pw_raw = "\u{1100}\u{0300}\u{1161}\u{0323}";
    let pw_once = "\u{AC00}\u{0300}\u{0323}";
    let pw_twice = "\u{AC00}\u{0323}\u{0300}";
    let c5_cases: [(&str, &[u8], &str); 6] = [
        ("C5.1 A + <1100><0300><1161><0323>", &c5_a, pw_raw),
        ("C5.2 B + <1100><0300><1161><0323>", &c5_b, pw_raw),
        ("C5.3 C + <1100><0300><1161><0323>", &c5_c, pw_raw),
        ("C5.4 B + <AC00><0300><0323>", &c5_b, pw_once),
        ("C5.5 C + <AC00><0300><0323>", &c5_c, pw_once),
        ("C5.6 C + <AC00><0323><0300>", &c5_c, pw_twice),
    ];
    let mut c5_pattern = String::new();
    println!("=== SafeDocs Unicode Passwords (Corrigendum #5) ===");
    for (label, pdf, password) in c5_cases {
        let ok = Document::open_with_password(pdf, password.as_bytes(), &limits).is_ok();
        c5_pattern.push(if ok { 'Y' } else { 'N' });
        println!("  {label:36} opened={ok}");
    }
    println!("  Corrigendum #5 pattern: {c5_pattern}");
    Ok(())
}

fn main() -> io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("torture") => {
            let dir = args
                .get(1)
                .ok_or_else(|| io::Error::other("usage: torture <dir> [--trace]"))?;
            let trace = if args.iter().any(|arg| arg == "--trace") {
                TraceMode::Verbose
            } else {
                TraceMode::Quiet
            };
            run_torture(Path::new(dir), trace)
        }
        Some("unicode-passwords") => {
            let dir = args
                .get(1)
                .ok_or_else(|| io::Error::other("usage: unicode-passwords <safedocs_dir>"))?;
            run_unicode_passwords(Path::new(dir))
        }
        Some("markdown-bench") => {
            let pdf_dir = args
                .get(1)
                .ok_or_else(|| io::Error::other("usage: markdown-bench <pdf_dir> <out_dir>"))?;
            let out_dir = args
                .get(2)
                .ok_or_else(|| io::Error::other("usage: markdown-bench <pdf_dir> <out_dir>"))?;
            run_markdown_bench(Path::new(pdf_dir), Path::new(out_dir))
        }
        Some("markdown-full-bench") => {
            let pdf_dir = args.get(1).ok_or_else(|| {
                io::Error::other("usage: markdown-full-bench <pdf_dir> <out_dir>")
            })?;
            let out_dir = args.get(2).ok_or_else(|| {
                io::Error::other("usage: markdown-full-bench <pdf_dir> <out_dir>")
            })?;
            run_markdown_full_bench(Path::new(pdf_dir), Path::new(out_dir))
        }
        _ => Err(io::Error::other(
            "usage: torture <dir> [--trace] | unicode-passwords <safedocs_dir> | markdown-bench <pdf_dir> <out_dir> | markdown-full-bench <pdf_dir> <out_dir>",
        )),
    }
}
