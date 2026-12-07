use crate::document::Document;
use crate::jpeg_decode::ColorTransform;
use crate::jpeg_transcode::{dct_scaled_size, transcode};
use crate::num::f64_to_usize;
use crate::object::{Dict, Object, Stream};
use crate::optimize::integer_value;

#[derive(Debug)]
pub(crate) struct JpegImage {
    pub(crate) bytes: Vec<u8>,
    pub(crate) resized: bool,
    pub(crate) stream: Stream,
}

pub(crate) fn jpeg_image(
    document: &Document<'_>,
    stream: &Stream,
    quality: Option<u32>,
    scale: Option<f64>,
) -> Option<JpegImage> {
    if quality.is_none() && scale.is_none() {
        return None;
    }
    let dict = &stream.dict;
    if [
        b"Mask".as_slice(),
        b"SMask",
        b"Matte",
        b"ImageMask",
        b"SMaskInData",
    ]
    .iter()
    .any(|key| dict.get(key).is_some())
        || integer_value(document, dict, b"BitsPerComponent") != Some(8)
    {
        return None;
    }
    let filter = single_item(document, dict.get(b"Filter")?)?;
    if !matches!(filter.as_name(), Some(b"DCTDecode" | b"DCT")) {
        return None;
    }
    let components = components(document, dict)?;
    let transform = color_transform(document, dict)?;
    let width = usize::try_from(integer_value(document, dict, b"Width")?).ok()?;
    let height = usize::try_from(integer_value(document, dict, b"Height")?).ok()?;
    let output = match scale {
        Some(factor) => dct_scaled_size(
            (width, height),
            (
                f64_to_usize((f64::from(u32::try_from(width).ok()?) * factor).floor()).max(1),
                f64_to_usize((f64::from(u32::try_from(height).ok()?) * factor).floor()).max(1),
            ),
        ),
        None => (width, height),
    };
    let resized = output != (width, height);
    if !resized && quality.is_none() {
        return None;
    }
    let encoded = stream.encoded_bytes(document.bytes()).ok()?;
    let bytes = transcode(
        encoded,
        components,
        (width, height),
        output,
        quality,
        transform,
    )?;
    let mut updated = dict.clone();
    updated.insert(b"Width", Object::Integer(i64::try_from(output.0).ok()?));
    updated.insert(b"Height", Object::Integer(i64::try_from(output.1).ok()?));
    Some(JpegImage {
        bytes,
        resized,
        stream: Stream {
            data: stream.data.clone(),
            decrypted: None,
            dict: updated,
        },
    })
}

fn single_item(document: &Document<'_>, value: &Object) -> Option<Object> {
    let resolved = document.follow(value).ok()?;
    if let Some(items) = resolved.as_array() {
        let [item] = items else {
            return None;
        };
        return document
            .follow(item)
            .ok()
            .map(|resolved_item| (*resolved_item).clone());
    }
    Some((*resolved).clone())
}

fn components(document: &Document<'_>, dict: &Dict) -> Option<usize> {
    let space = document.follow(dict.get(b"ColorSpace")?).ok()?;
    match space.as_name() {
        Some(b"DeviceGray") => Some(1),
        Some(b"DeviceRGB") => Some(3),
        _ => {
            let [name, profile] = space.as_array()? else {
                return None;
            };
            if name.as_name() != Some(b"ICCBased") {
                return None;
            }
            let profile_stream = document.follow(profile).ok()?;
            let count = integer_value(document, &profile_stream.as_stream()?.dict, b"N")?;
            match count {
                1 => Some(1),
                3 => Some(3),
                _ => None,
            }
        }
    }
}

fn color_transform(document: &Document<'_>, dict: &Dict) -> Option<ColorTransform> {
    let Some(params) = dict.get(b"DecodeParms").or_else(|| dict.get(b"DP")) else {
        return Some(ColorTransform::YCbCr);
    };
    let resolved = single_item(document, params)?;
    if matches!(resolved, Object::Null) {
        return Some(ColorTransform::YCbCr);
    }
    let fields = resolved.as_dict()?;
    if fields.get(b"ColorTransform").is_none() {
        return Some(ColorTransform::YCbCr);
    }
    match integer_value(document, fields, b"ColorTransform")? {
        0 => Some(ColorTransform::Untransformed),
        1 => Some(ColorTransform::YCbCr),
        _ => None,
    }
}
