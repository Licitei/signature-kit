fn encode_zip_error(magic: u32, version: u32, code: &str, message: &str) -> Outcome<Writer> {
    let capacity = 20_usize
        .saturating_add(code.len())
        .saturating_add(message.len());
    let mut out = Writer::with_capacity(capacity);
    out.u32(magic);
    out.u32(version);
    out.u32(1);
    sized_bytes(&mut out, code.as_bytes())?;
    sized_bytes(&mut out, message.as_bytes())?;
    out.done()
}

fn encode_zip_create(output: &ZipCreateOutput) -> Outcome<Writer> {
    match output {
        ZipCreateOutput::Ok(bytes) => {
            let mut out = Writer::with_capacity(16_usize.saturating_add(bytes.len()));
            out.u32(ZIP_CREATE_MAGIC);
            out.u32(ZIP_CREATE_VERSION);
            out.u32(0);
            sized_bytes(&mut out, bytes)?;
            out.done()
        }
        ZipCreateOutput::ZipError(error) => {
            #[cfg(any(feature = "tools", feature = "parsers"))]
            let code = error.code().as_str();
            #[cfg(not(any(feature = "tools", feature = "parsers")))]
            let code = "zip.ARCHIVE_TOO_LARGE";
            encode_zip_error(ZIP_CREATE_MAGIC, ZIP_CREATE_VERSION, code, error.message())
        }
    }
}

#[cfg(any(feature = "tools", feature = "parsers"))]
fn encode_zip_extract(output: &ZipExtractOutput) -> Outcome<Writer> {
    match output {
        ZipExtractOutput::Ok(entries) => {
            let payload = entries.iter().fold(16_usize, |total, entry| {
                total
                    .saturating_add(24)
                    .saturating_add(entry.name.len())
                    .saturating_add(entry.bytes.len())
            });
            let mut out = Writer::with_capacity(payload);
            out.u32(ZIP_EXTRACT_MAGIC);
            out.u32(ZIP_EXTRACT_VERSION);
            out.u32(0);
            out.u32(len32(entries.len())?);
            for entry in entries {
                sized_bytes(&mut out, entry.name.as_bytes())?;
                out.u32(entry.method);
                out.u32(entry.crc32);
                out.u64(entry.uncompressed_size);
                sized_bytes(&mut out, &entry.bytes)?;
            }
            out.done()
        }
        ZipExtractOutput::ZipError(error) => encode_zip_error(
            ZIP_EXTRACT_MAGIC,
            ZIP_EXTRACT_VERSION,
            error.code().as_str(),
            error.message(),
        ),
    }
}
