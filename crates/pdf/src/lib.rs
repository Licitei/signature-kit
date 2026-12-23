#![forbid(unsafe_code)]

extern crate alloc;

#[cfg(feature = "tools")]
pub mod book;
#[cfg(feature = "tools")]
pub mod book_index;
mod ccitt;
mod cff;
mod cmap;
mod color;
#[cfg(feature = "tools")]
mod columns;
pub mod deflate;
pub mod diagnostics;
#[cfg(feature = "tools")]
pub mod diff;
pub mod display;
pub mod document;
pub mod edit;
mod encryption;
pub mod failure;
mod filters;
mod font;
pub mod font_tables;
mod fontprog;
mod function;
mod glyph;
pub mod glyph_path;
mod image;
pub mod inflate;
pub mod inspection;
mod jpeg_dct;
mod jpeg_decode;
mod jpeg_encode;
pub mod jpeg_gray;
mod jpeg_huffman;
mod jpeg_tables;
mod jpeg_transcode;
#[cfg(feature = "tools")]
pub mod layout;
pub mod lazy;
#[cfg(feature = "tools")]
mod markdown;
pub mod num;
pub mod object;
#[cfg(feature = "tools")]
pub mod ocr_layer;
pub mod optimize;
mod optimize_jpeg;
#[cfg(feature = "tools")]
pub mod overlay;
pub mod photo;
pub mod photo_encode;
pub mod png;
#[cfg(feature = "tools")]
pub mod redact;
#[cfg(feature = "tools")]
mod redact_path;
pub mod render;
mod resample;
pub mod revision;
mod shading;
mod syntax;
#[cfg(feature = "tools")]
pub mod table;
mod text;
pub mod text_find;
pub mod transform;
#[cfg(feature = "tools")]
pub mod triage;
pub mod write;

#[cfg(test)]
mod fixture_corpus;
#[cfg(all(test, feature = "tools"))]
mod redaction_corpus;
#[cfg(test)]
mod test_pdf;

#[cfg(fuzzing)]
pub mod fuzzing;
