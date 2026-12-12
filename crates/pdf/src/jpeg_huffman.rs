#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "Huffman symbols and code lengths index fixed JPEG alphabets"
)]

use alloc::collections::BinaryHeap;
use core::cmp::Reverse;

use crate::num::sort_total;

const SYMBOLS: usize = 256;
const PADDING: usize = SYMBOLS;
const NODES: usize = SYMBOLS * 2 + 1;

#[derive(Debug)]
pub(crate) struct Histogram {
    counts: [u32; SYMBOLS],
}

impl Histogram {
    fn cost(&self, table: &[u8]) -> Option<u64> {
        let mut bits = u64::try_from(table.len()).ok()? * 8;
        let mut symbols = table.get(17..)?.iter();
        for (index, &count) in table.get(1..17)?.iter().enumerate() {
            for _ in 0..count {
                let symbol = usize::from(*symbols.next()?);
                bits += u64::from(self.counts[symbol]) * u64::try_from(index + 1).ok()?;
            }
        }
        Some(bits)
    }

    pub(crate) const fn new() -> Self {
        Self {
            counts: [0; SYMBOLS],
        }
    }

    pub(crate) fn optimized(&self, initial: &[u8]) -> Option<(Vec<u8>, u64)> {
        let mut queue = BinaryHeap::new();
        let mut parents = [usize::MAX; NODES];
        for (symbol, &count) in self
            .counts
            .iter()
            .enumerate()
            .filter(|(_, count)| **count != 0)
        {
            queue.push(Reverse((u64::from(count), symbol)));
        }
        if queue.is_empty() {
            return None;
        }
        queue.push(Reverse((1, PADDING)));
        let mut next = PADDING + 1;
        while queue.len() > 1 {
            let Reverse((first, left)) = queue.pop()?;
            let Reverse((second, right)) = queue.pop()?;
            parents[left] = next;
            parents[right] = next;
            queue.push(Reverse((first + second, next)));
            next += 1;
        }

        let mut lengths = [0_u16; SYMBOLS + 1];
        for (symbol, _) in parents.iter().enumerate().take(PADDING + 1) {
            let mut node = symbol;
            let mut depth = 0;
            while parents[node] != usize::MAX {
                node = parents[node];
                depth += 1;
            }
            lengths[depth] += 1;
        }
        for length in (17..lengths.len()).rev() {
            while lengths[length] > 0 {
                let shorter = (1..length - 1).rev().find(|&index| lengths[index] > 0)?;
                lengths[length] = lengths[length].checked_sub(2)?;
                lengths[length - 1] += 1;
                lengths[shorter + 1] += 2;
                lengths[shorter] -= 1;
            }
        }
        let last = (1..=16).rev().find(|&index| lengths[index] > 0)?;
        lengths[last] -= 1;
        let mut symbols: Vec<u8> = (0..=u8::MAX)
            .filter(|&symbol| self.counts[usize::from(symbol)] > 0)
            .collect();
        sort_total(&mut symbols, &|&left, &right| {
            self.counts[usize::from(right)]
                .cmp(&self.counts[usize::from(left)])
                .then_with(|| left.cmp(&right))
        });
        let mut segment = vec![*initial.first()?];
        for &count in &lengths[1..=16] {
            segment.push(u8::try_from(count).ok()?);
        }
        segment.extend_from_slice(&symbols);
        let savings = self.cost(initial)?.checked_sub(self.cost(&segment)?)?;
        (savings > 0).then_some((segment, savings))
    }

    pub(crate) const fn record(&mut self, symbol: usize) {
        self.counts[symbol] += 1;
    }
}
