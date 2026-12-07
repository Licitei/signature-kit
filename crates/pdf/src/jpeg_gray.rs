use crate::failure::{Failure, Outcome};
use crate::jpeg_dct::inverse;
use crate::jpeg_decode::{ColorTransform, Decoder, RowEvent};
use crate::png::Image;

/// Decodes the first component of a JPEG as 8-bit grayscale samples.
///
/// # Errors
///
/// Fails when the JPEG is malformed or uses an unsupported frame.
#[inline]
pub fn decode(jpeg: &[u8]) -> Outcome<Image> {
    gray(jpeg).ok_or_else(|| Failure::request("Unsupported JPEG image"))
}

fn gray(jpeg: &[u8]) -> Option<Image> {
    let decoder = Decoder::new(jpeg, ColorTransform::YCbCr)?;
    let (width, height) = (decoder.frame.width, decoder.frame.height);
    let rows = decoder.frame.planes().next()?.vertical.checked_mul(8)?;
    let mut samples = vec![0_u8; width.checked_mul(height)?];
    let mut top = 0_usize;
    decoder.decode(|event| {
        match event {
            RowEvent::Block {
                block,
                index: 0,
                quant,
                x,
                y,
            } => {
                let pixels = inverse(block, quant)?;
                let left = x.checked_mul(8)?;
                if left < width {
                    let copy = width.saturating_sub(left).min(8);
                    for (row, line) in pixels.as_chunks::<8>().0.iter().enumerate() {
                        let at = top.saturating_add(y.saturating_mul(8)).saturating_add(row);
                        if at < height {
                            let start = at.saturating_mul(width).saturating_add(left);
                            samples
                                .get_mut(start..start.saturating_add(copy))?
                                .copy_from_slice(line.get(..copy)?);
                        }
                    }
                }
            }
            RowEvent::End(_) => top = top.saturating_add(rows),
            RowEvent::Block { .. } => {}
        }
        Some(())
    })?;
    Some(Image {
        alpha: false,
        components: 1,
        height: u32::try_from(height).ok()?,
        samples,
        width: u32::try_from(width).ok()?,
    })
}
