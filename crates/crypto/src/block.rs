use crate::secret::wipe;

#[derive(Clone, Debug)]
pub(crate) struct Blocks<const N: usize> {
    buffer: [u8; N],
    length: u128,
    used: usize,
}

impl<const N: usize> Blocks<N> {
    pub(crate) fn finish<F>(&mut self, length: &[u8], mut compress: F)
    where
        F: FnMut(&[u8; N]),
    {
        let end = N.saturating_sub(length.len());
        if let Some(slot) = self.buffer.get_mut(self.used) {
            *slot = 0x80;
        }
        if let Some(rest) = self.buffer.get_mut(self.used.saturating_add(1)..) {
            rest.fill(0);
        }
        if self.used >= end {
            compress(&self.buffer);
            self.buffer.fill(0);
        }
        if let Some(slot) = self.buffer.get_mut(end..) {
            slot.copy_from_slice(length);
        }
        compress(&self.buffer);
        self.wipe();
    }

    pub(crate) const fn length(&self) -> u128 {
        self.length
    }

    pub(crate) const fn new() -> Self {
        Self {
            buffer: [0; N],
            length: 0,
            used: 0,
        }
    }

    pub(crate) fn update<F>(&mut self, data: &[u8], mut compress: F)
    where
        F: FnMut(&[u8; N]),
    {
        let added = u128::try_from(data.len()).unwrap_or_default();
        self.length = self.length.wrapping_add(added);
        let mut next = data;
        if self.used != 0 {
            let space = N.saturating_sub(self.used).min(data.len());
            if let Some((head, rest)) = data.split_at_checked(space) {
                if let Some(slot) = self
                    .buffer
                    .get_mut(self.used..self.used.saturating_add(space))
                {
                    slot.copy_from_slice(head);
                }
                self.used = self.used.saturating_add(space);
                if self.used < N {
                    return;
                }
                compress(&self.buffer);
                self.used = 0;
                next = rest;
            }
        }
        let (blocks, remaining) = next.as_chunks::<N>();
        for block in blocks {
            compress(block);
        }
        if let Some(slot) = self.buffer.get_mut(..remaining.len()) {
            slot.copy_from_slice(remaining);
            self.used = remaining.len();
        }
    }

    pub(crate) fn wipe(&mut self) {
        wipe(&mut self.buffer);
        self.length = 0;
        self.used = 0;
    }
}

pub(crate) fn padded(data: &[u8], block: usize, length: &[u8]) -> Vec<u8> {
    let end = data.len().saturating_add(1).saturating_add(length.len());
    let zeros = end.wrapping_neg() & block.saturating_sub(1);
    let mut input = Vec::with_capacity(end.saturating_add(zeros));
    input.extend_from_slice(data);
    input.push(0x80);
    input.resize(input.len().saturating_add(zeros), 0);
    input.extend_from_slice(length);
    input
}
