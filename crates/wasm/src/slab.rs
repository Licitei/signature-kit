use core::num::NonZeroU32;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct DocumentHandle(NonZeroU32);

impl DocumentHandle {
    fn index(self) -> usize {
        usize::from(u16::try_from(self.raw() & 0xffff).unwrap_or_default())
    }

    pub(crate) const fn raw(self) -> u32 {
        self.0.get()
    }
}

struct Slot<T> {
    handle: DocumentHandle,
    value: Option<T>,
}

pub(crate) struct Slab<T> {
    free: Vec<usize>,
    slots: Vec<Slot<T>>,
}

impl<T> Slab<T> {
    pub(crate) fn get(&mut self, raw: u32) -> Option<&mut T> {
        self.slot(raw)?.value.as_mut()
    }

    pub(crate) fn insert(&mut self, value: T) -> Option<DocumentHandle> {
        if let Some(index) = self.free.pop() {
            let slot = self.slots.get_mut(index)?;
            slot.value = Some(value);
            return Some(slot.handle);
        }
        let index = u16::try_from(self.slots.len()).ok()?;
        let handle = DocumentHandle(NonZeroU32::new(0x1_0000 | u32::from(index))?);
        self.slots.push(Slot {
            handle,
            value: Some(value),
        });
        Some(handle)
    }

    pub(crate) const fn new() -> Self {
        Self {
            free: Vec::new(),
            slots: Vec::new(),
        }
    }

    pub(crate) fn remove(&mut self, raw: u32) -> Option<T> {
        let slot = self.slot(raw)?;
        let value = slot.value.take()?;
        if let Some(next) = raw.checked_add(0x1_0000).and_then(NonZeroU32::new) {
            let index = slot.handle.index();
            slot.handle = DocumentHandle(next);
            self.free.push(index);
        }
        Some(value)
    }

    fn slot(&mut self, raw: u32) -> Option<&mut Slot<T>> {
        let handle = DocumentHandle(NonZeroU32::new(raw)?);
        self.slots
            .get_mut(handle.index())
            .filter(|slot| slot.handle == handle)
    }
}

#[cfg(test)]
mod tests {
    use super::Slab;

    #[test]
    fn retired_slot_never_aliases_an_old_generation() {
        let mut slab = Slab::new();
        let other = slab.insert(7_u32).unwrap().raw();
        let first = slab.insert(0).unwrap().raw();
        let mut handle = first;
        for generation in 1..=u32::from(u16::MAX) {
            assert_eq!(slab.remove(handle), Some(generation - 1));
            let next = slab.insert(generation).unwrap().raw();
            assert_ne!(handle, next);
            assert_eq!(slab.get(first), None);
            assert_eq!(slab.remove(handle), None);
            assert_eq!(slab.get(other).copied(), Some(7));
            handle = next;
        }
        assert_eq!(slab.slots.len(), 3);
    }
}

#[cfg(kani)]
mod proofs {
    use super::Slab;

    #[kani::proof]
    #[kani::unwind(6)]
    fn stale_handle_cannot_access_reused_slot() {
        let mut slab = Slab::new();
        let before: u32 = kani::any();
        let after: u32 = kani::any();
        let old = slab.insert(before).unwrap();
        assert_eq!(slab.remove(old.raw()), Some(before));
        let new = slab.insert(after).unwrap();
        assert_eq!(old.index(), new.index());
        assert_ne!(old, new);
        assert!(slab.get(old.raw()).is_none());
        assert!(slab.remove(old.raw()).is_none());
        assert_eq!(slab.get(new.raw()).copied(), Some(after));
        kani::cover!(before != after);
    }
}
