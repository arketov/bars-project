//! Строки журнала о поиске: по ним объясняется медленный поиск. Только числа, коды и устройства —
//! ни текста запроса, ни документов, ни сообщений провайдера.

use std::time::Duration;

use bars_core::search::SearchTimings;

/// Время этапов одного поиска; `None` — этапа не было или значение неизвестно.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct SearchStages {
    pub total: Duration,
    /// Ожидание загрузки моделей до поиска.
    pub model_load: Duration,
    /// Ожидание замка проекта.
    pub gate: Duration,
    pub core: SearchTimings,
    pub embed_wait: Option<Duration>,
    pub rerank_wait: Option<Duration>,
    pub embed_device: Option<&'static str>,
    pub rerank_device: Option<&'static str>,
}

/// Строка об успешном поиске.
pub(super) fn done_line(results: usize, stages: &SearchStages) -> String {
    let ms = |value: Option<Duration>| {
        value.map_or_else(|| "—".to_string(), |value| value.as_millis().to_string())
    };
    format!(
        "Поиск завершён: {results} результатов, {} мс; этапы, мс: модели {}, замок проекта {}, \
         embed {} (мьютекс модели {}), отбор {}, rerank {} (мьютекс модели {}), пар rerank {}; \
         устройство: embed {}, rerank {}",
        stages.total.as_millis(),
        stages.model_load.as_millis(),
        stages.gate.as_millis(),
        ms(stages.core.embed),
        ms(stages.embed_wait),
        stages.core.candidates.as_millis(),
        ms(stages.core.rerank),
        ms(stages.rerank_wait),
        stages.core.rerank_pairs,
        stages.embed_device.unwrap_or("—"),
        stages.rerank_device.unwrap_or("—"),
    )
}

/// Код причины, по которой включённый rerank в выдачу не вошёл: упал при выполнении или пропущен
/// до поиска с кодом `skipped`.
pub(super) fn rerank_fallback_code(
    execution_failed: bool,
    skipped: Option<&'static str>,
) -> Option<&'static str> {
    if execution_failed {
        Some("rerank_execution_failed")
    } else {
        skipped
    }
}

/// Строка о поиске без rerank.
pub(super) fn fallback_line(code: &str, total: Duration) -> String {
    format!(
        "Поиск выполнен без rerank: код {code}, {} мс; подробности — в ответе поиска",
        total.as_millis()
    )
}

/// Строка о поиске, ответа которого никто не дождался.
pub(super) fn cancelled_line(total: Duration) -> String {
    format!(
        "Поиск отменён: ответа никто не ждёт, {} мс",
        total.as_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_line_keeps_the_beginning_and_marks_unknown_stages() {
        let ms = Duration::from_millis;
        let line = done_line(
            3,
            &SearchStages {
                total: ms(120),
                model_load: ms(1),
                gate: ms(2),
                core: SearchTimings {
                    embed: Some(ms(30)),
                    candidates: ms(40),
                    rerank: None,
                    rerank_pairs: 0,
                },
                embed_wait: Some(ms(5)),
                embed_device: Some("cpu"),
                ..SearchStages::default()
            },
        );
        assert!(
            line.starts_with("Поиск завершён: 3 результатов, 120 мс; "),
            "{line}"
        );
        assert!(
            line.contains("замок проекта 2, embed 30 (мьютекс модели 5), отбор 40"),
            "{line}"
        );
        assert!(
            line.contains("rerank — (мьютекс модели —), пар rerank 0"),
            "{line}"
        );
        assert!(line.ends_with("embed cpu, rerank —"), "{line}");
    }

    #[test]
    fn cancelled_search_is_logged_with_its_duration() {
        assert_eq!(
            cancelled_line(Duration::from_millis(9)),
            "Поиск отменён: ответа никто не ждёт, 9 мс"
        );
    }

    #[test]
    fn rerank_fallback_is_logged_by_code_and_duration() {
        assert_eq!(rerank_fallback_code(false, None), None);
        assert_eq!(
            rerank_fallback_code(false, Some("model_loading")),
            Some("model_loading")
        );
        assert_eq!(
            rerank_fallback_code(true, None),
            Some("rerank_execution_failed")
        );
        assert_eq!(
            fallback_line("model_unavailable", Duration::from_millis(7)),
            "Поиск выполнен без rerank: код model_unavailable, 7 мс; подробности — в ответе поиска"
        );
    }
}
