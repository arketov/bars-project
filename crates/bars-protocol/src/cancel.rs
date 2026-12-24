//! Отмена вызова, ответа которого никто не ждёт (`docs/architecture/protocol.md`, «Отмена вызова»).
//!
//! Признак — общий флаг на время вызова. Его поднимают цикл соединения, когда клиент закрыл канал, и
//! окно; читает только тот обработчик, которому есть что прервать (поиск). Future вызова не
//! отбрасывается никогда: часть методов пишет документы.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

tokio::task_local! { static FLAG: Arc<AtomicBool>; }

/// Выполняет вызов с признаком отмены `flag`.
pub async fn cancellable<F: Future>(flag: Arc<AtomicBool>, call: F) -> F::Output {
    FLAG.scope(flag, call).await
}

/// Признак отмены текущего вызова; вне [`cancellable`] — флаг, который никто не поднимет.
pub fn cancel_flag() -> Arc<AtomicBool> {
    FLAG.try_with(Arc::clone).unwrap_or_default()
}
