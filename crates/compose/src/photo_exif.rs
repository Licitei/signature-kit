use crate::photo::Orientation;

pub(crate) const fn orientation(_exif: &[u8]) -> Orientation {
    Orientation::Normal
}
