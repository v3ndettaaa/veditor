//! Edits belong to one immutable PDF session. A text item is identified by
//! its placement ID. The UI retains the corresponding input entity for redo.
use crate::ink::Stroke;

#[derive(Debug, Clone)]
pub enum Edit {
    Ink(Stroke),
    Text {
        id: u64,
        page: usize,
        x: f32,
        y: f32,
    },
}

#[derive(Default)]
pub struct History {
    pub edits: Vec<Edit>,
    redo: Vec<Edit>,
    pub revision: u64,
}
impl History {
    pub fn push(&mut self, edit: Edit) {
        self.edits.push(edit);
        self.redo.clear();
        self.revision += 1;
    }
    pub fn undo(&mut self) {
        if let Some(edit) = self.edits.pop() {
            self.redo.push(edit);
            self.revision += 1;
        }
    }
    pub fn redo(&mut self) {
        if let Some(edit) = self.redo.pop() {
            self.edits.push(edit);
            self.revision += 1;
        }
    }
    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replacing_an_undone_item_invalidates_redo() {
        let mut h = History::default();
        let item = Edit::Text {
            id: 0,
            page: 2,
            x: 1.,
            y: 2.,
        };
        h.push(item.clone());
        h.undo();
        h.redo();
        h.undo();
        assert!(h.edits.is_empty() && h.can_redo());
        h.push(item);
        assert!(!h.can_redo());
        assert_eq!(h.revision, 5);
    }
}
