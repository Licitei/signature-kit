use crate::decode::{Class, Form, Tag, split_elements};
use crate::error::{Error, Reason};
use crate::oid::{encode_oid, push_base128, push_decimal};
use crate::time::{Civil, civil_from_seconds};

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Writer {
    buffer: Vec<u8>,
}

impl Writer {
    #[inline]
    pub fn constructed<R, F>(&mut self, tag: Tag, body: F) -> R
    where
        F: FnOnce(&mut Self) -> R,
    {
        let start = self.buffer.len();
        let result = body(self);
        let content = self.buffer.split_off(start);
        self.header(tag, content.len());
        self.buffer.extend_from_slice(&content);
        result
    }

    #[inline]
    pub fn context<R, F>(&mut self, number: u32, form: Form, body: F) -> R
    where
        F: FnOnce(&mut Self) -> R,
    {
        self.constructed(Tag::context(number, form), body)
    }

    #[inline]
    #[must_use]
    pub fn finish(self) -> Vec<u8> {
        self.buffer
    }

    /// # Errors
    ///
    /// Returns a structure error when the time is outside years 0000 to 9999 or `millis` exceeds 999.
    #[inline]
    pub fn generalized_time(&mut self, seconds: i64, millis: u16) -> Result<(), Error> {
        let civil = civil_from_seconds(seconds)
            .filter(|civil| (0..=9_999).contains(&civil.year) && millis <= 999)
            .ok_or(Error::new(Reason::TimeOutOfRange))?;
        let mut text = String::new();
        push_civil(&mut text, civil, 4);
        if millis != 0 {
            let mut fraction = String::from(".");
            push_decimal(&mut fraction, u64::from(millis), 3);
            text.push_str(fraction.trim_end_matches('0'));
        }
        text.push('Z');
        self.primitive(Tag::GENERALIZED_TIME, text.as_bytes());
        Ok(())
    }

    fn header(&mut self, tag: Tag, length: usize) {
        let class_bits = match tag.class {
            Class::Universal => 0x00,
            Class::Application => 0x40,
            Class::Context => 0x80,
            Class::Private => 0xc0,
        };
        let form_bit = match tag.form {
            Form::Primitive => 0x00,
            Form::Constructed => 0x20,
        };
        match u8::try_from(tag.number) {
            Ok(number) if number < 0x1f => self.buffer.push(class_bits | form_bit | number),
            _ => {
                self.buffer.push(class_bits | form_bit | 0x1f);
                push_base128(&mut self.buffer, u64::from(tag.number));
            }
        }
        match u8::try_from(length) {
            Ok(short) if short < 0x80 => self.buffer.push(short),
            _ => {
                let octets = u64::try_from(length).unwrap_or(u64::MAX).to_be_bytes();
                let start = octets.iter().position(|byte| *byte != 0).unwrap_or(7);
                let significant = octets.get(start..).unwrap_or_default();
                let count = u8::try_from(significant.len()).unwrap_or_default();
                self.buffer.push(0x80 | count);
                self.buffer.extend_from_slice(significant);
            }
        }
    }

    #[inline]
    pub fn integer_bytes(&mut self, bytes: &[u8]) {
        let mut content = bytes;
        while let [first, second, ..] = content
            && ((*first == 0 && *second < 0x80) || (*first == 0xff && *second >= 0x80))
        {
            content = content.get(1..).unwrap_or_default();
        }
        if content.is_empty() {
            self.primitive(Tag::INTEGER, &[0]);
        } else {
            self.primitive(Tag::INTEGER, content);
        }
    }

    #[inline]
    pub fn integer_u64(&mut self, value: u64) {
        let mut bytes = [0_u8; 9];
        for (slot, byte) in bytes.iter_mut().skip(1).zip(value.to_be_bytes()) {
            *slot = byte;
        }
        self.integer_bytes(&bytes);
    }

    #[inline]
    #[must_use]
    pub const fn new() -> Self {
        Self { buffer: Vec::new() }
    }

    #[inline]
    pub fn null(&mut self) {
        self.primitive(Tag::NULL, &[]);
    }

    #[inline]
    pub fn octet_string(&mut self, bytes: &[u8]) {
        self.primitive(Tag::OCTET_STRING, bytes);
    }

    #[inline]
    pub fn oid(&mut self, encoded: &[u8]) {
        self.primitive(Tag::OID, encoded);
    }

    /// # Errors
    ///
    /// Returns an OID error when `dotted` is not a valid OBJECT IDENTIFIER.
    #[inline]
    pub fn oid_str(&mut self, dotted: &str) -> Result<(), Error> {
        let encoded = encode_oid(dotted)?;
        self.primitive(Tag::OID, &encoded);
        Ok(())
    }

    #[inline]
    pub fn primitive(&mut self, tag: Tag, content: &[u8]) {
        self.header(tag, content.len());
        self.buffer.extend_from_slice(content);
    }

    #[inline]
    pub fn raw(&mut self, bytes: &[u8]) {
        self.buffer.extend_from_slice(bytes);
    }

    #[inline]
    pub fn sequence<R, F>(&mut self, body: F) -> R
    where
        F: FnOnce(&mut Self) -> R,
    {
        self.constructed(Tag::SEQUENCE, body)
    }

    #[inline]
    pub fn set<R, F>(&mut self, body: F) -> R
    where
        F: FnOnce(&mut Self) -> R,
    {
        let start = self.buffer.len();
        let result = body(self);
        let content = self.buffer.split_off(start);
        self.header(Tag::SET, content.len());
        match split_elements(&content) {
            Some(elements) => {
                let mut sorted: Vec<&[u8]> = Vec::with_capacity(elements.len());
                for element in elements {
                    let index = sorted.partition_point(|existing| *existing <= element);
                    sorted.insert(index, element);
                }
                for element in sorted {
                    self.buffer.extend_from_slice(element);
                }
            }
            None => self.buffer.extend_from_slice(&content),
        }
        result
    }

    /// # Errors
    ///
    /// Returns a structure error when the time is outside years 1950 to 2049.
    #[inline]
    pub fn utc_time(&mut self, seconds: i64) -> Result<(), Error> {
        let civil = civil_from_seconds(seconds)
            .filter(|civil| (1_950..=2_049).contains(&civil.year))
            .ok_or(Error::new(Reason::TimeOutOfRange))?;
        let mut text = String::new();
        push_civil(
            &mut text,
            Civil {
                year: civil.year.rem_euclid(100),
                ..civil
            },
            2,
        );
        text.push('Z');
        self.primitive(Tag::UTC_TIME, text.as_bytes());
        Ok(())
    }
}

fn push_civil(text: &mut String, civil: Civil, year_width: usize) {
    push_decimal(
        text,
        u64::try_from(civil.year).unwrap_or_default(),
        year_width,
    );
    for field in [
        civil.month,
        civil.day,
        civil.hour,
        civil.minute,
        civil.second,
    ] {
        push_decimal(text, u64::from(field), 2);
    }
}
