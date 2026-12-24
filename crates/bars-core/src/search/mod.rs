//! Поиск по индексу проекта: один поиск на баллах сигналов, с операторами запроса, реранком, порогом
//! и свёрткой кусков раздела (`docs/features/search/hybrid-search.md`, ADR-0007).

mod duplicates;
pub mod fulltext;
mod hybrid;
pub mod operators;
mod params;
mod similar;
mod vector_top;

use std::cell::RefCell;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

thread_local! {
    static CANCEL: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// Признак отмены поиска в этом потоке, пока значение живо.
pub struct CancelScope(Option<Arc<AtomicBool>>);

impl Drop for CancelScope {
    fn drop(&mut self) {
        CANCEL.set(self.0.take());
    }
}

/// Поиск в этом потоке прерывается, когда `flag` поднят: перед эмбеддингом запроса, перед rerank и
/// между пачками rerank.
#[must_use]
pub fn cancel_scope(flag: Arc<AtomicBool>) -> CancelScope {
    CancelScope(CANCEL.replace(Some(flag)))
}

/// Поднят ли признак отмены поиска этого потока; вне [`cancel_scope`] — нет.
pub fn is_cancelled() -> bool {
    CANCEL.with_borrow(|flag| {
        flag.as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
    })
}

pub use duplicates::{
    Change, Differences, DuplicateChunk, DuplicateCounts, DuplicateItem, DuplicateKind,
    DuplicatesRequest, DuplicatesResponse, DuplicatesSnapshot, duplicates,
    duplicates_from_snapshot, duplicates_snapshot,
};
pub use hybrid::{
    DELTA_ID_OFFSET, HitSignals, IndexView, LinkedDocuments, PoolCandidate, PoolDump, SearchError,
    SearchHit, SearchResponse, SearchTimings, WeakHit, candidate_trace, scored_pool, search,
    search_expanded, search_in_view, search_with_links, search_with_signals,
};
pub use operators::ParsedQuery;
pub use params::{AppliedParams, ScoreKind, ScoreWeights, SearchRequest, SearchSettings};
pub use similar::{
    SimilarRequest, SimilarResponse, chunk_public_at_line, chunk_public_at_line_in_view, similar,
    similar_in_view,
};
