use std::fs;

use super::*;
use crate::indexing::chunking::ChunkingParams;
use crate::indexing::indexer::{IndexSettings, update_index};
use crate::models::{EmbedError, Embedder, ModelFingerprint};
use crate::storage::Journal;

const DOC: &str = "---\ntitle: Заголовок\n---\n\n# Раздел\n\nТекст раздела.\n\n\n\n";

struct FlatEmbedder {
    fingerprint: ModelFingerprint,
}

impl Embedder for FlatEmbedder {
    fn fingerprint(&self) -> &ModelFingerprint {
        &self.fingerprint
    }

    fn embed(&mut self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        Ok(texts.iter().map(|_| vec![1.0, 0.0]).collect())
    }
}

fn indexed() -> (tempfile::TempDir, Index) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("docs")).unwrap();
    fs::write(dir.path().join("docs/a.md"), DOC).unwrap();
    let mut index = Index::open(&dir.path().join("index.sqlite"), Journal::Wal).unwrap();
    let mut embedder = FlatEmbedder {
        fingerprint: ModelFingerprint {
            source: "builtin".into(),
            model: "flat".into(),
            dim: 2,
            doc_prefix: String::new(),
        },
    };
    let settings = IndexSettings {
        chunking: ChunkingParams::default(),
        docs_root: "docs".into(),
    };
    update_index(dir.path(), &mut index, &settings, &mut embedder).unwrap();
    (dir, index)
}

fn at(index: &Index, path: &str, line: i64) -> Result<String, SearchError> {
    chunk_public_at_line(index, "docs", path, line)
}

#[test]
fn a_line_of_the_file_without_a_chunk_takes_the_nearest_chunk() {
    let (_dir, index) = indexed();
    let section = at(&index, "a.md", 7).unwrap();
    // Строка frontmatter — ближайший следующий чанк, пустой хвост файла — ближайший прежний.
    assert_eq!(at(&index, "a.md", 1).unwrap(), section);
    assert_eq!(at(&index, "a.md", 10).unwrap(), section);
}

#[test]
fn missing_document_and_line_beyond_the_end_are_named_apart() {
    let (_dir, index) = indexed();
    let beyond = at(&index, "a.md", 1000).unwrap_err().to_string();
    assert!(beyond.contains("нет строки 1000"), "{beyond}");
    let unknown = at(&index, "нет.md", 1).unwrap_err().to_string();
    assert!(unknown.contains("документа нет в индексе"), "{unknown}");
}
