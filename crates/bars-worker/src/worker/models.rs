//! Модели в памяти воркера: ленивая загрузка, мьютекс на модель, пачки (`docs/architecture/worker.md`,
//! «Модели в памяти воркера»).
//!
//! Отпечаток модели известен по настройкам и без загрузки: проверка Т-25 не загружает модель.
//! Сама модель грузится при первом эмбеддинге и остаётся в памяти, пока настройки не сменят её.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

mod resident;
use resident::{Resident, take_idle};
mod retirement;
use retirement::Retirement;
#[cfg(test)]
mod retirement_tests;

use bars_core::models::{
    Accelerator, BGE_RERANKER_V2_M3_ID, BuiltinReranker, EmbedError, Embedder, HttpEmbedder,
    HttpReranker, LogprobReranker, ModelFailure, ModelFingerprint, RemoteTarget, RerankError,
    Reranker, builtin_model, download_percent, load_builtin_embedder, prepare_environment,
    remote_fingerprint,
};
use bars_core::secrets::{KeyRef, OsSecrets, SecretStore};
use bars_core::settings::{EmbedSettings, ModelSource, RerankSettings, Settings};

use super::lock;

#[derive(Clone)]
struct SlotRuntime {
    state: &'static str,
    execution: bars_core::models::ExecutionInfo,
}

impl Default for SlotRuntime {
    fn default() -> Self {
        Self {
            state: "unloaded",
            execution: Default::default(),
        }
    }
}

fn same_embed(a: &EmbedSettings, b: &EmbedSettings) -> bool {
    if a.source != b.source {
        return false;
    }
    // HTTP options cannot change a builtin session; replacing it can keep two
    // multi-GiB copies alive while indexing/search still holds the old Arc.
    if a.source == ModelSource::Builtin {
        return a.model == b.model && a.accelerator == b.accelerator;
    }
    let mut a = a.clone();
    a.accelerator = b.accelerator;
    a == *b
}

fn same_rerank(a: &RerankSettings, b: &RerankSettings) -> bool {
    if a.source != b.source {
        return false;
    }
    if a.source == ModelSource::Builtin {
        return a.model == b.model && a.accelerator == b.accelerator;
    }
    let mut a = a.clone();
    // enabled управляет lifecycle, а не форматом сессии. Опрос нового состояния
    // после выключения не должен синхронно запускать дорогой drop.
    a.enabled = b.enabled;
    a.accelerator = b.accelerator;
    a == *b
}

/// Сколько текстов встроенная модель считает за один захват мьютекса. Между пачками мьютекс
/// свободен, и эмбеддинг поискового запроса ждёт не дольше одной пачки.
pub const BATCH_SIZE: usize = 4;

/// Предел пачки встроенной модели по объёму: число текстов, умноженное на длину самого длинного
/// в пачке (в символах). Время пачки растёт быстрее длины: четыре чанка по 3 500 символов
/// считаются около 8 с, и запрос ждал бы столько же. Один текст длиннее предела идёт один.
pub const BATCH_CHARS: usize = 3_000;

/// Откуда воркер берёт модели по настройкам.
pub trait ModelProvider: Send + Sync {
    /// Отпечаток embed-модели из настроек, без загрузки. У внешней модели размерность до первого
    /// ответа провайдера неизвестна и равна нулю.
    fn fingerprint(&self, settings: &Settings) -> Result<ModelFingerprint, EmbedError>;

    /// Загружает embed-модель; вызывается при первом эмбеддинге.
    fn load(&self, settings: &Settings) -> Result<Box<dyn Embedder + Send>, EmbedError>;

    /// Сколько текстов уходит модели за один захват мьютекса.
    fn batch_size(&self, _settings: &Settings) -> usize {
        BATCH_SIZE
    }

    /// Предел пачки по объёму в символах (`BATCH_CHARS`); `None` — пачки считаются только по числу
    /// текстов (внешние модели: запрос по сети, паддинга у них нет).
    fn batch_chars(&self, _settings: &Settings) -> Option<usize> {
        None
    }

    /// Загружает rerank-модель; вызывается при первом реранке.
    fn load_reranker(&self, _settings: &Settings) -> Result<Box<dyn Reranker + Send>, RerankError> {
        Err(RerankError::Load(
            "rerank-модель в этой сборке не подключена".into(),
        ))
    }

    /// Грузится ли модель долго (скачивание, чтение весов): тогда поиск не ждёт загрузку, а
    /// запускает её в фоне и отвечает `model_loading`. У внешних моделей загрузки нет.
    fn background_load(&self, _settings: &Settings, _reranker: bool) -> bool {
        false
    }

    /// Ход скачивания встроенной модели в процентах; `None`, если провайдер его не знает.
    fn download_percent(&self, _id: &str, _settings: &Settings) -> Option<u8> {
        None
    }

    /// Получает файлы; провайдер без отдельного artifact API использует свой loader.
    fn download(&self, settings: &Settings, reranker: bool) -> Result<(), ModelFailure> {
        download_with_loader(self, settings, reranker)
    }
}

fn download_with_loader<P: ModelProvider + ?Sized>(
    provider: &P,
    settings: &Settings,
    reranker: bool,
) -> Result<(), ModelFailure> {
    if reranker {
        provider
            .load_reranker(settings)
            .map(drop)
            .map_err(|e| ModelFailure::from_library(e.to_string()))
    } else {
        provider.load(settings).map(drop).map_err(|e| e.failure())
    }
}

/// Модели по настройкам: встроенные из `~/.bars/models` и внешние по HTTP (Т-17). Ключи внешних
/// провайдеров берутся из хранилища ОС.
pub struct ConfiguredProvider {
    models_dir: PathBuf,
    secrets: Arc<dyn SecretStore>,
}

/// Прежнее имя: когда-то провайдер знал только встроенную bge-m3.
pub type BuiltinProvider = ConfiguredProvider;

impl ConfiguredProvider {
    /// Папка моделей и хранилище ключей ОС. Выставляет окружение процесса для встроенных
    /// моделей, поэтому вызывается при старте воркера, до рабочих потоков.
    pub fn new(models_dir: PathBuf) -> Self {
        Self::with_secrets(models_dir, Arc::new(OsSecrets::default()))
    }

    pub fn with_secrets(models_dir: PathBuf, secrets: Arc<dyn SecretStore>) -> Self {
        prepare_environment(&models_dir);
        Self {
            models_dir,
            secrets,
        }
    }

    fn target(
        &self,
        source: ModelSource,
        model: &str,
        base_url: Option<&str>,
        key_name: Option<&str>,
        key_env: Option<&str>,
    ) -> Result<RemoteTarget, String> {
        let base_url = base_url
            .ok_or_else(|| format!("для источника `{}` не задан `base_url`", source.as_str()))?;
        Ok(RemoteTarget {
            source: source.as_str(),
            base_url: base_url.to_string(),
            model: model.to_string(),
            key: KeyRef {
                name: key_name.map(str::to_string),
                env: key_env.map(str::to_string),
                store: Arc::clone(&self.secrets),
            },
        })
    }

    fn embed_target(&self, embed: &EmbedSettings) -> Result<RemoteTarget, EmbedError> {
        self.target(
            embed.source,
            &embed.model,
            embed.base_url.as_deref(),
            embed.api_key_name.as_deref(),
            embed.api_key_env.as_deref(),
        )
        .map_err(EmbedError::Load)
    }
}

impl ModelProvider for ConfiguredProvider {
    fn download(&self, settings: &Settings, reranker: bool) -> Result<(), ModelFailure> {
        if !reranker
            && settings.embed.source == ModelSource::Builtin
            && builtin_model(&settings.embed.model)
                .is_some_and(|m| m.backend == bars_core::models::Backend::Gguf)
        {
            return bars_core::models::download_gguf_artifact(
                &self.models_dir,
                &settings.embed.model,
            );
        }
        if !reranker
            && settings.embed.source == ModelSource::Builtin
            && builtin_model(&settings.embed.model)
                .is_some_and(|m| m.backend == bars_core::models::Backend::Onnx)
        {
            return bars_core::models::download_onnx_artifacts(
                &self.models_dir,
                &settings.embed.model,
            );
        }
        download_with_loader(self, settings, reranker)
    }

    fn fingerprint(&self, settings: &Settings) -> Result<ModelFingerprint, EmbedError> {
        let embed = &settings.embed;
        match embed.source {
            ModelSource::Builtin => builtin_model(&embed.model)
                .map(|model| model.fingerprint())
                .ok_or_else(|| {
                    EmbedError::Load(format!(
                        "модели `{}` нет во встроенном каталоге",
                        embed.model
                    ))
                }),
            source => Ok(remote_fingerprint(source.as_str(), &embed.model)),
        }
    }

    fn load(&self, settings: &Settings) -> Result<Box<dyn Embedder + Send>, EmbedError> {
        let embed = &settings.embed;
        match embed.source {
            ModelSource::Builtin => {
                load_builtin_embedder(&embed.model, &self.models_dir, settings.embed.accelerator)
            }
            _ => Ok(Box::new(HttpEmbedder::new(
                self.embed_target(embed)?,
                embed.batch_size,
            ))),
        }
    }

    fn batch_size(&self, settings: &Settings) -> usize {
        match settings.embed.source {
            ModelSource::Builtin => BATCH_SIZE,
            _ => settings.embed.batch_size,
        }
    }

    fn batch_chars(&self, settings: &Settings) -> Option<usize> {
        (settings.embed.source == ModelSource::Builtin).then_some(BATCH_CHARS)
    }

    fn background_load(&self, settings: &Settings, reranker: bool) -> bool {
        let source = if reranker {
            settings.rerank.source
        } else {
            settings.embed.source
        };
        source == ModelSource::Builtin
    }

    fn download_percent(&self, id: &str, settings: &Settings) -> Option<u8> {
        if id == BGE_RERANKER_V2_M3_ID {
            Some(bars_core::models::reranker_download_percent(
                &self.models_dir,
                settings.rerank.accelerator,
            ))
        } else {
            download_percent(&self.models_dir, id)
        }
    }

    fn load_reranker(&self, settings: &Settings) -> Result<Box<dyn Reranker + Send>, RerankError> {
        let rerank = &settings.rerank;
        match rerank.source {
            ModelSource::Builtin => {
                if rerank.model != BGE_RERANKER_V2_M3_ID {
                    return Err(RerankError::Load(format!(
                        "встроенный rerank один: {BGE_RERANKER_V2_M3_ID}, а не `{}`",
                        rerank.model
                    )));
                }
                Ok(Box::new(BuiltinReranker::bge_reranker_v2_m3(
                    &self.models_dir,
                    settings.rerank.accelerator,
                )?))
            }
            source => {
                let target = self
                    .target(
                        source,
                        &rerank.model,
                        rerank.base_url.as_deref(),
                        rerank.api_key_name.as_deref(),
                        rerank.api_key_env.as_deref(),
                    )
                    .map_err(RerankError::Load)?;
                if matches!(source, ModelSource::Ollama | ModelSource::Lmstudio) {
                    Ok(Box::new(LogprobReranker::new(
                        target,
                        rerank.parallel_requests,
                        rerank.context_tokens,
                    )))
                } else {
                    Ok(Box::new(HttpReranker::new(target)))
                }
            }
        }
    }
}

/// Сколько запросов поиска идёт к одной удалённой модели одновременно: больше — риск ответа 429.
const REMOTE_QUERIES: usize = 4;
/// Как часто ожидание очереди к удалённой модели проверяет отмену поиска.
const PERMIT_RECHECK: Duration = Duration::from_millis(50);
/// Сколько последних векторов запроса помнит слот удалённой модели (около 1 МБ при 4096 числах).
const RECENT_QUERIES: usize = 64;

/// Места для одновременных запросов поиска к удалённой модели.
struct Permits {
    free: Mutex<usize>,
    released: Condvar,
}

impl Default for Permits {
    fn default() -> Self {
        Self {
            free: Mutex::new(REMOTE_QUERIES),
            released: Condvar::new(),
        }
    }
}

struct Permit<'a>(&'a Permits);

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        *lock(&self.0.free) += 1;
        self.0.released.notify_one();
    }
}

impl Permits {
    /// Ждёт свободное место; `None` — поиск этого потока отменён.
    fn acquire(&self) -> Option<Permit<'_>> {
        let mut free = lock(&self.free);
        loop {
            if bars_core::search::is_cancelled() {
                // Сигнал об освобождении мог достаться этому потоку: передать его дальше.
                self.released.notify_one();
                return None;
            }
            if *free > 0 {
                *free -= 1;
                return Some(Permit(self));
            }
            free = match self.released.wait_timeout(free, PERMIT_RECHECK) {
                Ok((guard, _)) => guard,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }
}

/// Загружена ли модель слота, не дожидаясь замка. Занятый мьютекс сам по себе ничего не значит:
/// модель либо грузится, либо уже считает пачку индексации или чужой запрос. Различает их
/// состояние слота, которое меняется под тем же мьютексом (ISS-18).
fn loaded<M>(slot: &Mutex<Resident<M>>, runtime: &Mutex<SlotRuntime>) -> bool {
    match slot.try_lock() {
        Ok(guard) => guard.model.is_some(),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner().model.is_some(),
        Err(std::sync::TryLockError::WouldBlock) => lock(runtime).state == "ready",
    }
}

/// Один замок на скачивание и загрузку встроенных моделей, перечень того, что грузится сейчас,
/// и ошибки фоновых загрузок. Две загрузки не идут вместе: вторая находит файлы первой в кэше и
/// не качает их заново (`docs/features/models/local-models.md`, «Один замок на скачивание и загрузку»).
#[derive(Default)]
struct Loads {
    gate: Mutex<()>,
    /// Сколько загрузок и заявок на фоновую загрузку числится у модели.
    active: Mutex<HashMap<String, usize>>,
    failed: Mutex<HashMap<String, LoadFailure>>,
}

/// Последняя неудача загрузки модели и срок, до которого фоновая загрузка не повторяется (ISS-71).
struct LoadFailure {
    failure: ModelFailure,
    /// Неудач подряд: растёт пауза; успех и «Повторить» обнуляют.
    attempts: u32,
    retry_at: Instant,
}

/// Пауза перед повтором фоновой загрузки после первой неудачи и её предел
/// (`docs/features/models/local-models.md`, «Пауза перед повтором загрузки»).
const RETRY_PAUSE_FIRST: Duration = Duration::from_secs(30);
const RETRY_PAUSE_MAX: Duration = Duration::from_secs(300);

/// Пауза после `attempts`-й неудачи подряд: 30 с, 60 с, 120 с, 240 с, дальше 5 минут.
fn retry_pause(attempts: u32) -> Duration {
    let doublings = attempts.saturating_sub(1).min(16);
    (RETRY_PAUSE_FIRST * (1u32 << doublings)).min(RETRY_PAUSE_MAX)
}

/// Снимает модель с перечня «грузится» при выходе, в том числе при панике загрузчика.
struct ActiveGuard<'a> {
    loads: &'a Loads,
    id: &'a str,
}

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.loads.release(self.id);
    }
}

/// Заявка на фоновую загрузку: держит модель в перечне «грузится» от проверки до конца потока.
struct LoadClaim {
    loads: Arc<Loads>,
    id: String,
}

impl Drop for LoadClaim {
    fn drop(&mut self) {
        self.loads.release(&self.id);
    }
}

impl Loads {
    fn acquire(&self, id: &str) {
        *lock(&self.active).entry(id.to_string()).or_insert(0) += 1;
    }

    fn release(&self, id: &str) {
        let mut active = lock(&self.active);
        if let Some(count) = active.get_mut(id) {
            *count -= 1;
            if *count == 0 {
                active.remove(id);
            }
        }
    }

    /// Проверка «никто не грузит» и запись заявки идут под одним замком: два одновременных
    /// поиска не запускают два потока загрузки (ISS-71).
    fn claim(loads: &Arc<Self>, id: &str) -> Option<LoadClaim> {
        let mut active = lock(&loads.active);
        if active.contains_key(id) {
            return None;
        }
        active.insert(id.to_string(), 1);
        Some(LoadClaim {
            loads: Arc::clone(loads),
            id: id.to_string(),
        })
    }

    /// Выполняет загрузку модели `id` под общим замком. Модель числится загружаемой и пока ждёт
    /// замок: поиск отвечает `model_loading`, а не стоит в очереди.
    fn run<T>(&self, id: &str, load: impl FnOnce() -> T) -> T {
        self.acquire(id);
        let _active = ActiveGuard { loads: self, id };
        let _gate = lock(&self.gate);
        load()
    }

    /// То же для модели, у которой может не быть ключа: внешним моделям замок не нужен.
    fn run_keyed<T>(&self, id: Option<&str>, load: impl FnOnce() -> T) -> T {
        match id {
            Some(id) => self.run(id, load),
            None => load(),
        }
    }

    fn fail(&self, id: &str, failure: ModelFailure) {
        self.fail_at(id, failure, Instant::now());
    }

    fn fail_at(&self, id: &str, failure: ModelFailure, now: Instant) {
        let mut failed = lock(&self.failed);
        let attempts = failed.get(id).map_or(1, |last| last.attempts + 1);
        failed.insert(
            id.to_string(),
            LoadFailure {
                failure,
                attempts,
                retry_at: now + retry_pause(attempts),
            },
        );
    }

    /// Неудача, пока длится пауза перед повтором: поиск получает её снова и загрузку не запускает.
    /// После паузы запись остаётся (растёт счёт неудач), но поиск запускает загрузку заново.
    fn pending_failure(&self, id: &str) -> Option<ModelFailure> {
        self.pending_failure_at(id, Instant::now())
    }

    fn pending_failure_at(&self, id: &str, now: Instant) -> Option<ModelFailure> {
        let failed = lock(&self.failed);
        let last = failed.get(id)?;
        (now < last.retry_at).then(|| last.failure.clone())
    }

    /// Успешная загрузка и кнопка «Повторить» снимают запись вместе с паузой и счётом.
    fn clear_failure(&self, id: &str) {
        lock(&self.failed).remove(id);
    }
}

/// Готовность встроенной модели к поиску.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readiness {
    Ready,
    /// Модель скачивается или грузится; ход скачивания в процентах, 100 — файлы на месте.
    Loading {
        percent: u8,
    },
    /// Фоновая загрузка не удалась; вид ошибки выбирает экран окна.
    Failed(ModelFailure),
}

type Loader = Box<dyn Fn() -> Result<Box<dyn Embedder + Send>, EmbedError> + Send + Sync>;

/// Одна модель за мьютексом.
pub struct ModelSlot {
    retirement: Arc<Retirement>,
    fingerprint: ModelFingerprint,
    batch_size: usize,
    batch_chars: Option<usize>,
    loader: Loader,
    model: Mutex<Resident<Box<dyn Embedder + Send>>>,
    /// Сколько запросов поиска ждут модель. Пока их больше нуля, индексация не берёт мьютекс:
    /// он не честный, и без этого пачки индексации идут подряд, а запрос не доходит до модели.
    waiting_queries: AtomicUsize,
    runtime: Mutex<SlotRuntime>,
    /// Отпечаток из модели: у внешней размерность известна только после ответа провайдера.
    /// Хранится отдельно, чтобы его чтение не зависело от занятости модели.
    learned: Mutex<Option<ModelFingerprint>>,
    /// Запросы поиска к удалённой модели идут одновременно, мимо мьютекса модели.
    queries: Permits,
    /// Пачки индексации к удалённой модели идут по одной.
    indexing: Mutex<()>,
    /// Последние векторы запросов удалённой модели; `None` — слот их не помнит.
    recent: Option<Mutex<VecDeque<(String, Vec<f32>)>>>,
}

impl Drop for ModelSlot {
    fn drop(&mut self) {
        if let Some(model) = lock(&self.model).model.take() {
            self.retirement.release(model);
        }
    }
}

/// Как часто индексация проверяет, что запросов поиска у модели не осталось.
const QUERY_RECHECK: Duration = Duration::from_millis(2);

impl ModelSlot {
    /// Отпечаток по настройкам: у внешней модели размерность в нём может быть неизвестна.
    pub fn fingerprint(&self) -> &ModelFingerprint {
        &self.fingerprint
    }

    /// Лучший известный отпечаток: у загруженной внешней модели размерность уже из ответа.
    fn known_fingerprint(&self) -> ModelFingerprint {
        lock(&self.learned)
            .clone()
            .unwrap_or_else(|| self.fingerprint.clone())
    }

    fn learn(&self, fingerprint: &ModelFingerprint) {
        let mut learned = lock(&self.learned);
        if learned.as_ref() != Some(fingerprint) {
            *learned = Some(fingerprint.clone());
        }
    }

    /// Вектор такого же недавнего запроса: удалённая модель второй раз не спрашивается.
    fn recent_query(&self, text: &str) -> Option<Vec<f32>> {
        let mut recent = lock(self.recent.as_ref()?);
        let position = recent.iter().position(|(query, _)| query == text)?;
        let entry = recent.remove(position)?;
        let vector = entry.1.clone();
        recent.push_back(entry);
        Some(vector)
    }

    fn remember_query(&self, text: &str, vector: &[f32]) {
        let Some(recent) = &self.recent else { return };
        let mut recent = lock(recent);
        recent.retain(|(query, _)| query != text);
        if recent.len() >= RECENT_QUERIES {
            recent.pop_front();
        }
        recent.push_back((text.to_string(), vector.to_vec()));
    }

    /// Загружена ли модель. Не ждёт: пока модель грузится, ответ «нет»; пока считает — «да».
    pub fn is_loaded(&self) -> bool {
        loaded(&self.model, &self.runtime)
    }

    /// Выполняет `f` над моделью, загрузив её, если надо. Уступает модель запросам поиска: пока
    /// они ждут, не берёт мьютекс. Удалённая модель считает без мьютекса, пачки идут по одной.
    fn with<R>(
        &self,
        f: impl FnOnce(&mut (dyn Embedder + Send)) -> Result<R, EmbedError>,
    ) -> Result<R, EmbedError> {
        while self.waiting_queries.load(Ordering::SeqCst) > 0 {
            std::thread::sleep(QUERY_RECHECK);
        }
        self.run(f)
    }

    /// То же для запроса поиска: встаёт в очередь перед пачками индексации. В `waited` — сколько
    /// запрос ждал модель. К удалённой модели одновременно идут до `REMOTE_QUERIES` запросов.
    fn with_priority<R>(
        &self,
        waited: &mut Duration,
        f: impl FnOnce(&mut (dyn Embedder + Send)) -> Result<R, EmbedError>,
    ) -> Result<R, EmbedError> {
        let started = Instant::now();
        self.waiting_queries.fetch_add(1, Ordering::SeqCst);
        let mut guard = lock(&self.model);
        *waited = started.elapsed();
        self.waiting_queries.fetch_sub(1, Ordering::SeqCst);
        // Пока запрос стоял в очереди, его могли бросить: модель не занимается.
        if bars_core::search::is_cancelled() {
            return Err(EmbedError::Embed("поиск отменён".into()));
        }
        let fork = self.loaded_model(&mut guard)?.fork();
        if let Some(mut fork) = fork {
            drop(guard);
            let queued = Instant::now();
            let permit = self.queries.acquire();
            *waited += queued.elapsed();
            let Some(_permit) = permit else {
                return Err(EmbedError::Embed("поиск отменён".into()));
            };
            return self.use_fork(fork.as_mut(), f);
        }
        self.use_resident(&mut guard, f)
    }

    fn run<R>(
        &self,
        f: impl FnOnce(&mut (dyn Embedder + Send)) -> Result<R, EmbedError>,
    ) -> Result<R, EmbedError> {
        let mut guard = self.lock_after_queries();
        let fork = self.loaded_model(&mut guard)?.fork();
        if let Some(mut fork) = fork {
            drop(guard);
            let _batch = lock(&self.indexing);
            return self.use_fork(fork.as_mut(), f);
        }
        self.use_resident(&mut guard, f)
    }

    /// Загружает модель, ничего не считая.
    fn prepare(&self) -> Result<(), EmbedError> {
        let mut guard = self.lock_after_queries();
        self.loaded_model(&mut guard)?;
        guard.last_used = Instant::now();
        Ok(())
    }

    /// Мьютекс модели, когда его не ждёт ни один запрос поиска.
    fn lock_after_queries(&self) -> MutexGuard<'_, Resident<Box<dyn Embedder + Send>>> {
        loop {
            let guard = lock(&self.model);
            // Запрос мог прийти, пока эта пачка уже ждала замок (ISS-16).
            if self.waiting_queries.load(Ordering::SeqCst) == 0 {
                return guard;
            }
            drop(guard);
            std::thread::sleep(QUERY_RECHECK);
        }
    }

    /// Модель слота; загружает её, если она не в памяти.
    fn loaded_model<'a>(
        &self,
        resident: &'a mut Resident<Box<dyn Embedder + Send>>,
    ) -> Result<&'a mut Box<dyn Embedder + Send>, EmbedError> {
        if resident.model.is_none() {
            *lock(&self.runtime) = SlotRuntime {
                state: "loading",
                ..SlotRuntime::default()
            };
            match (self.loader)() {
                Ok(model) => {
                    *lock(&self.runtime) = SlotRuntime {
                        state: "ready",
                        execution: model.execution(),
                    };
                    self.learn(model.fingerprint());
                    resident.model = Some(model);
                }
                Err(error) => {
                    lock(&self.runtime).state = "failed";
                    return Err(error);
                }
            }
        }
        Ok(resident
            .model
            .as_mut()
            .expect("модель загружена строкой выше"))
    }

    fn use_resident<R>(
        &self,
        resident: &mut Resident<Box<dyn Embedder + Send>>,
        f: impl FnOnce(&mut (dyn Embedder + Send)) -> Result<R, EmbedError>,
    ) -> Result<R, EmbedError> {
        let model = self.loaded_model(resident)?;
        let result = f(model.as_mut());
        self.learn(model.fingerprint());
        resident.last_used = Instant::now();
        result
    }

    fn use_fork<R>(
        &self,
        fork: &mut (dyn Embedder + Send),
        f: impl FnOnce(&mut (dyn Embedder + Send)) -> Result<R, EmbedError>,
    ) -> Result<R, EmbedError> {
        let result = f(fork);
        self.learn(fork.fingerprint());
        result
    }
}

/// Embed-модель для индексации и поиска: мьютекс берётся на пачку, а не на весь вызов.
#[derive(Clone)]
pub struct SharedEmbedder {
    slot: Arc<ModelSlot>,
    /// Обновляется после каждого обращения к модели: размерность внешней модели узнаётся из ответа.
    fingerprint: ModelFingerprint,
    /// Сколько последний вектор запроса ждал мьютекс модели.
    query_wait: Option<Duration>,
}

impl SharedEmbedder {
    fn new(slot: Arc<ModelSlot>) -> Self {
        let fingerprint = slot.known_fingerprint();
        Self {
            slot,
            fingerprint,
            query_wait: None,
        }
    }

    pub fn slot(&self) -> &Arc<ModelSlot> {
        &self.slot
    }

    /// Ожидание мьютекса модели последним вектором запроса; `None` — запроса не было.
    pub fn query_wait(&self) -> Option<Duration> {
        self.query_wait
    }

    fn refresh(&mut self) {
        self.fingerprint = self.slot.known_fingerprint();
    }
}

impl Embedder for SharedEmbedder {
    fn execution(&self) -> bars_core::models::ExecutionInfo {
        lock(&self.slot.runtime).execution.clone()
    }
    fn fingerprint(&self) -> &ModelFingerprint {
        &self.fingerprint
    }

    fn prepare(&mut self) -> Result<(), EmbedError> {
        self.slot.prepare()?;
        self.refresh();
        Ok(())
    }

    fn embed(&mut self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        // Короткие тексты считаются вместе: пачка дополняется до самого длинного текста.
        let order = length_order(texts);
        let sorted: Vec<&str> = order.iter().map(|&index| texts[index]).collect();

        let mut vectors = Vec::with_capacity(texts.len());
        for batch in split_batches(&sorted, self.slot.batch_size, self.slot.batch_chars) {
            let part = self.slot.with(|model| model.embed(batch))?;
            if part.len() != batch.len() {
                return Err(EmbedError::Count {
                    expected: batch.len(),
                    got: part.len(),
                });
            }
            vectors.extend(part);
        }
        self.refresh();

        let mut result = vec![Vec::new(); texts.len()];
        for (vector, &index) in vectors.into_iter().zip(&order) {
            result[index] = vector;
        }
        Ok(result)
    }

    fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
        let mut waited = Duration::ZERO;
        if let Some(vector) = self.slot.recent_query(text) {
            self.query_wait = Some(waited);
            self.refresh();
            return Ok(vector);
        }
        let vector = self
            .slot
            .with_priority(&mut waited, |model| model.embed_query(text));
        self.query_wait = Some(waited);
        let vector = vector?;
        self.slot.remember_query(text, &vector);
        self.refresh();
        Ok(vector)
    }
}

/// Порядок текстов по длине в символах — в той же мере, что предел пачки.
fn length_order(texts: &[&str]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..texts.len()).collect();
    order.sort_by_key(|&index| texts[index].chars().count());
    order
}

/// Режет тексты, отсортированные по длине, на пачки: не больше `size` текстов и, если задан
/// `chars`, не больше `chars` символов с учётом дополнения до самого длинного текста пачки.
fn split_batches<'a>(
    sorted: &'a [&'a str],
    size: usize,
    chars: Option<usize>,
) -> Vec<&'a [&'a str]> {
    let mut batches = Vec::new();
    let mut start = 0;
    while start < sorted.len() {
        let mut end = start + 1;
        while end < sorted.len() && end - start < size {
            let longest = sorted[end].chars().count();
            if chars.is_some_and(|limit| (end - start + 1) * longest > limit) {
                break;
            }
            end += 1;
        }
        batches.push(&sorted[start..end]);
        start = end;
    }
    batches
}

type RerankLoader = Box<dyn Fn() -> Result<Box<dyn Reranker + Send>, RerankError> + Send + Sync>;

/// Одна rerank-модель за мьютексом.
pub struct RerankSlot {
    retirement: Arc<Retirement>,
    loader: RerankLoader,
    model: Mutex<Resident<Box<dyn Reranker + Send>>>,
    runtime: Mutex<SlotRuntime>,
    /// Реранки удалённой моделью идут одновременно, мимо мьютекса модели.
    queries: Permits,
}

impl Drop for RerankSlot {
    fn drop(&mut self) {
        if let Some(model) = lock(&self.model).model.take() {
            self.retirement.release(model);
        }
    }
}

impl RerankSlot {
    /// Загружена ли модель; не ждёт, пока она грузится, и не путает занятость с загрузкой.
    pub fn is_loaded(&self) -> bool {
        loaded(&self.model, &self.runtime)
    }
}

/// Rerank-модель для поиска: грузится при первом реранке.
#[derive(Clone)]
pub struct SharedReranker {
    slot: Arc<RerankSlot>,
    /// Сколько последний rerank ждал мьютекс модели.
    wait: Option<Duration>,
}

impl SharedReranker {
    pub fn slot(&self) -> &Arc<RerankSlot> {
        &self.slot
    }

    /// Ожидание мьютекса модели последним rerank; `None` — его не было.
    pub fn wait(&self) -> Option<Duration> {
        self.wait
    }
}

impl SharedReranker {
    /// Загружает модель, если она ещё не загружена.
    fn prepare(&self) -> Result<(), RerankError> {
        let mut guard = lock(&self.slot.model);
        if bars_core::search::is_cancelled() {
            return Err(RerankError::Rerank("поиск отменён".into()));
        }
        self.loaded_model(&mut guard)?;
        guard.last_used = Instant::now();
        Ok(())
    }

    // Загрузка и использование непрерывно держат model-lock: reaper не может
    // забрать модель между prepare и inference. Удалённую модель reaper не трогает,
    // она считает копией без замка, до `REMOTE_QUERIES` реранков сразу.
    fn with<R>(
        &self,
        waited: &mut Duration,
        f: impl FnOnce(&mut (dyn Reranker + Send)) -> Result<R, RerankError>,
    ) -> Result<R, RerankError> {
        let started = Instant::now();
        let mut guard = lock(&self.slot.model);
        *waited = started.elapsed();
        if bars_core::search::is_cancelled() {
            return Err(RerankError::Rerank("поиск отменён".into()));
        }
        let model = self.loaded_model(&mut guard)?;
        if let Some(mut fork) = model.fork() {
            drop(guard);
            let queued = Instant::now();
            let permit = self.slot.queries.acquire();
            *waited += queued.elapsed();
            let Some(_permit) = permit else {
                return Err(RerankError::Rerank("поиск отменён".into()));
            };
            return f(fork.as_mut());
        }
        let result = f(model.as_mut());
        guard.last_used = Instant::now();
        result
    }

    /// Модель слота; загружает её, если она не в памяти.
    fn loaded_model<'a>(
        &self,
        resident: &'a mut Resident<Box<dyn Reranker + Send>>,
    ) -> Result<&'a mut Box<dyn Reranker + Send>, RerankError> {
        if resident.model.is_none() {
            lock(&self.slot.runtime).state = "loading";
            match (self.slot.loader)() {
                Ok(model) => {
                    *lock(&self.slot.runtime) = SlotRuntime {
                        state: "ready",
                        execution: model.execution(),
                    };
                    resident.model = Some(model);
                }
                Err(error) => {
                    lock(&self.slot.runtime).state = "failed";
                    return Err(error);
                }
            }
        }
        Ok(resident
            .model
            .as_mut()
            .expect("модель загружена строкой выше"))
    }
}

impl Reranker for SharedReranker {
    fn execution(&self) -> bars_core::models::ExecutionInfo {
        lock(&self.slot.runtime).execution.clone()
    }
    fn rerank(&mut self, query: &str, documents: &[&str]) -> Result<Vec<f32>, RerankError> {
        let mut waited = Duration::ZERO;
        let scores = self.with(&mut waited, |model| model.rerank(query, documents));
        self.wait = Some(waited);
        scores
    }
}

/// Какая embed-модель сейчас в памяти.
struct Current {
    fingerprint: ModelFingerprint,
    embed: EmbedSettings,
    slot: Arc<ModelSlot>,
}

/// Какая rerank-модель сейчас в памяти.
struct CurrentRerank {
    rerank: RerankSettings,
    slot: Arc<RerankSlot>,
}

/// Менеджер моделей воркера.
pub struct Models {
    retirement: Arc<Retirement>,
    pub(super) operations: Arc<Mutex<super::operations::Journal>>,
    provider: Arc<dyn ModelProvider>,
    current: Mutex<Option<Current>>,
    current_rerank: Mutex<Option<CurrentRerank>>,
    loads: Arc<Loads>,
}

/// Ключ замка загрузки: встроенная модель по `id`, у внешней ключа нет.
fn load_key(source: ModelSource, model: &str) -> Option<String> {
    (source == ModelSource::Builtin).then(|| model.to_string())
}

impl Models {
    pub(super) fn retry_preparation(
        &self,
        settings: &Settings,
        reranker: bool,
    ) -> Result<(), String> {
        let id = if reranker {
            &settings.rerank.model
        } else {
            &settings.embed.model
        };
        self.loads.clear_failure(id);
        let state = if reranker {
            self.rerank_readiness(settings)
        } else {
            self.embed_readiness(settings)
                .map_err(|_| "Не удалось подготовить модель".to_string())?
        };
        match state {
            Readiness::Loading { .. } => Ok(()),
            Readiness::Ready => Err("Модель уже готова; повтор не требуется".into()),
            Readiness::Failed(_) => {
                Err("Не удалось начать подготовку; проверьте настройки модели".into())
            }
        }
    }
    /// «Повторить» на экране ошибки: паузы перед повтором загрузки снимаются, счёт неудач
    /// обнуляется, следующий поиск загружает модель сразу (ISS-71).
    pub fn reset_pauses(&self) {
        lock(&self.loads.failed).clear();
    }
    pub(super) fn operation_percent(&self, settings: &Settings, reranker: bool) -> Option<u8> {
        self.provider.download_percent(
            if reranker {
                &settings.rerank.model
            } else {
                &settings.embed.model
            },
            settings,
        )
    }
    /// Убирает владение текущими слотами; выполняющиеся запросы сохраняют свои Arc.
    pub(super) fn clear(&self) {
        let embed = lock(&self.current).take();
        let rerank = lock(&self.current_rerank).take();
        drop(embed);
        drop(rerank);
        self.retirement.flush();
    }

    /// Освобождает только свободные встроенные сессии. Старые Arc и HTTP не затрагивает.
    /// Блокирующий drop вызывается вне замков менеджера и модели.
    pub fn release_idle(&self, rerank_enabled: bool, embed_idle: Duration, rerank_idle: Duration) {
        // Не накладываем создание новой сессии на дорогой drop старой. Уже идущую
        // загрузку не ждём; готовые модели продолжают inference без этого gate.
        let _retirement_gate = match self.loads.gate.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return,
        };
        let embed = lock(&self.current)
            .as_ref()
            .filter(|current| current.embed.source == ModelSource::Builtin)
            .map(|current| Arc::clone(&current.slot));
        let rerank = lock(&self.current_rerank)
            .as_ref()
            .filter(|current| current.rerank.source == ModelSource::Builtin)
            .map(|current| Arc::clone(&current.slot));
        let now = Instant::now();
        if let Some(slot) = embed {
            let retired = take_idle(&slot.model, now, embed_idle, || {
                *lock(&slot.runtime) = SlotRuntime::default();
            });
            let released = retired.is_some();
            drop(retired);
            if released {
                log::info!("Неиспользуемая embed-модель выгружена");
            }
        }
        if let Some(slot) = rerank {
            let ttl = if rerank_enabled {
                rerank_idle
            } else {
                Duration::ZERO
            };
            let retired = take_idle(&slot.model, now, ttl, || {
                *lock(&slot.runtime) = SlotRuntime::default();
            });
            let released = retired.is_some();
            drop(retired);
            if released {
                log::info!("Неиспользуемая rerank-модель выгружена");
            }
        }
    }

    pub fn runtime(&self, settings: &Settings) -> Option<bars_protocol::ModelsRuntime> {
        let embed = self.embedder(settings).ok()?;
        let rerank = self.reranker(settings);
        let snapshot = |model: &str,
                        source: ModelSource,
                        requested: Accelerator,
                        slot: &Mutex<SlotRuntime>| {
            let state = lock(slot).clone();
            bars_protocol::ModelRuntime {
                model: model.into(),
                source: source.as_str().into(),
                requested: match requested {
                    Accelerator::Auto => "auto",
                    Accelerator::Cpu => "cpu",
                }
                .into(),
                state: state.state.into(),
                backend: state.execution.backend.into(),
                actual: state.execution.actual.map(str::to_string),
                fallback_reason: state.execution.fallback_reason,
                precision: state.execution.precision.map(str::to_string),
                revision: state.execution.revision.map(str::to_string),
            }
        };
        Some(bars_protocol::ModelsRuntime {
            embed: snapshot(
                &settings.embed.model,
                settings.embed.source,
                settings.embed.accelerator,
                &embed.slot.runtime,
            ),
            rerank: snapshot(
                &settings.rerank.model,
                settings.rerank.source,
                settings.rerank.accelerator,
                &rerank.slot.runtime,
            ),
        })
    }
    pub fn new(provider: Arc<dyn ModelProvider>) -> Self {
        let loads = Arc::default();
        let retirement = Arc::new(Retirement::new(Arc::clone(&loads)));
        Self {
            retirement,
            operations: Arc::default(),
            provider,
            current: Mutex::new(None),
            current_rerank: Mutex::new(None),
            loads,
        }
    }

    /// Отпечаток модели из настроек; модель не загружается.
    pub fn fingerprint(&self, settings: &Settings) -> Result<ModelFingerprint, EmbedError> {
        self.provider.fingerprint(settings)
    }

    /// Графовый контекст не запускает загрузку/скачивание и не вызывает внешний provider.
    pub fn resident_local_embedder(&self, settings: &Settings) -> Option<SharedEmbedder> {
        if settings.embed.source != ModelSource::Builtin {
            return None;
        }
        let current = lock(&self.current);
        let current = current
            .as_ref()
            .filter(|m| same_embed(&m.embed, &settings.embed) && m.slot.is_loaded())?;
        Some(SharedEmbedder::new(Arc::clone(&current.slot)))
    }

    /// Embed-модель по настройкам. Модель из прежних настроек выгружается, как только её
    /// отпустят все, кто с ней работает (смена модели в настройках, `worker.md`).
    pub fn embedder(&self, settings: &Settings) -> Result<SharedEmbedder, EmbedError> {
        let fingerprint = self.provider.fingerprint(settings)?;
        let mut current = lock(&self.current);
        if let Some(existing) = current.as_ref()
            && existing.fingerprint == fingerprint
            && same_embed(&existing.embed, &settings.embed)
        {
            return Ok(SharedEmbedder::new(Arc::clone(&existing.slot)));
        }
        let provider = Arc::clone(&self.provider);
        let loads = Arc::clone(&self.loads);
        let key = load_key(settings.embed.source, &settings.embed.model);
        let owned = settings.clone();
        let operations = Arc::clone(&self.operations);
        let retirement = Arc::clone(&self.retirement);
        let slot = Arc::new(ModelSlot {
            retirement: Arc::clone(&self.retirement),
            fingerprint: fingerprint.clone(),
            batch_size: self.provider.batch_size(settings).max(1),
            batch_chars: self.provider.batch_chars(settings),
            loader: Box::new(move || {
                let id = begin_model(&operations, &owned, false, "prepare");
                let _attempt = ModelAttempt(Arc::clone(&operations), id);
                // Очередь drop должна опередить constructor, иначе живы обе сессии.
                if key.is_some() {
                    retirement.flush();
                }
                let result = loads.run_keyed(key.as_deref(), || {
                    lock(&operations).edit(id, |op| op.state = "running".into());
                    provider.load(&owned).and_then(|mut model| {
                        model.prepare()?;
                        Ok(model)
                    })
                });
                match &result {
                    Ok(_) => loads.clear_failure(&owned.embed.model),
                    Err(error) => loads.fail(&owned.embed.model, error.failure()),
                }
                finish_model(&operations, id, result.is_ok());
                result
            }),
            model: Mutex::new(Resident::default()),
            waiting_queries: AtomicUsize::new(0),
            runtime: Mutex::new(SlotRuntime::default()),
            learned: Mutex::new(None),
            queries: Permits::default(),
            indexing: Mutex::new(()),
            recent: (settings.embed.source == ModelSource::Remote).then(Mutex::default),
        });
        let retired = current.replace(Current {
            fingerprint,
            embed: settings.embed.clone(),
            slot: Arc::clone(&slot),
        });
        drop(current);
        drop(retired);
        Ok(SharedEmbedder::new(slot))
    }

    /// Скачивает файлы встроенной модели (кнопка «Скачать»), под общим load-gate.
    /// Блокирующий вызов; ошибка достаётся и следующему поиску по этой модели.
    pub fn download(&self, settings: &Settings, reranker: bool) -> Result<(), ModelFailure> {
        self.download_operation(settings, reranker, None)
    }

    pub(super) fn download_operation(
        &self,
        settings: &Settings,
        reranker: bool,
        operation: Option<u64>,
    ) -> Result<(), ModelFailure> {
        self.retirement.flush();
        let id = if reranker {
            &settings.rerank.model
        } else {
            &settings.embed.model
        };
        let result = self.loads.run(id, || {
            if let Some(operation) = operation {
                lock(&self.operations).edit(operation, |op| op.state = "running".into());
            }
            self.provider.download(settings, reranker)
        });
        match &result {
            Ok(()) => self.loads.clear_failure(id),
            Err(failure) => self.loads.fail(id, failure.clone()),
        }
        result
    }

    /// Встроенные модели, которые скачиваются или грузятся сейчас.
    pub fn loading_ids(&self) -> HashSet<String> {
        lock(&self.loads.active).keys().cloned().collect()
    }

    /// Готова ли embed-модель к поиску. Если загрузка долгая (`background_load`) и модель не
    /// загружена, запускает её в фоне и сообщает ход: поиск не ждёт скачивание.
    pub fn embed_readiness(&self, settings: &Settings) -> Result<Readiness, EmbedError> {
        let mut embedder = self.embedder(settings)?;
        if !self.provider.background_load(settings, false) || embedder.slot().is_loaded() {
            return Ok(Readiness::Ready);
        }
        let id = settings.embed.model.clone();
        if let Some(failure) = self.loads.pending_failure(&id) {
            return Ok(Readiness::Failed(failure));
        }
        if let Some(claim) = Loads::claim(&self.loads, &id) {
            std::thread::spawn(move || {
                let _claim = claim;
                let _ = embedder.prepare();
            });
        }
        Ok(Readiness::Loading {
            percent: self.provider.download_percent(&id, settings).unwrap_or(0),
        })
    }

    /// То же для rerank-модели: пока она скачивается или грузится, поиск идёт без rerank.
    pub fn rerank_readiness(&self, settings: &Settings) -> Readiness {
        let reranker = self.reranker(settings);
        if !self.provider.background_load(settings, true) || reranker.slot().is_loaded() {
            return Readiness::Ready;
        }
        let id = settings.rerank.model.clone();
        if let Some(failure) = self.loads.pending_failure(&id) {
            return Readiness::Failed(failure);
        }
        if let Some(claim) = Loads::claim(&self.loads, &id) {
            std::thread::spawn(move || {
                let _claim = claim;
                let _ = reranker.prepare();
            });
        }
        Readiness::Loading {
            percent: self.provider.download_percent(&id, settings).unwrap_or(0),
        }
    }

    /// Rerank-модель по настройкам; загружается при первом реранке. Модель из прежних настроек
    /// выгружается, как только её отпустят все, кто с ней работает.
    pub fn reranker(&self, settings: &Settings) -> SharedReranker {
        let mut current = lock(&self.current_rerank);
        if let Some(existing) = current.as_ref()
            && same_rerank(&existing.rerank, &settings.rerank)
        {
            return SharedReranker {
                slot: Arc::clone(&existing.slot),
                wait: None,
            };
        }
        let provider = Arc::clone(&self.provider);
        let loads = Arc::clone(&self.loads);
        let key = load_key(settings.rerank.source, &settings.rerank.model);
        let owned = settings.clone();
        let operations = Arc::clone(&self.operations);
        let retirement = Arc::clone(&self.retirement);
        let slot = Arc::new(RerankSlot {
            retirement: Arc::clone(&self.retirement),
            loader: Box::new(move || {
                let id = begin_model(&operations, &owned, true, "prepare");
                let _attempt = ModelAttempt(Arc::clone(&operations), id);
                if key.is_some() {
                    retirement.flush();
                }
                let result = loads.run_keyed(key.as_deref(), || {
                    lock(&operations).edit(id, |op| op.state = "running".into());
                    provider.load_reranker(&owned)
                });
                match &result {
                    Ok(_) => loads.clear_failure(&owned.rerank.model),
                    Err(error) => loads.fail(
                        &owned.rerank.model,
                        ModelFailure::from_library(error.to_string()),
                    ),
                }
                finish_model(&operations, id, result.is_ok());
                result
            }),
            runtime: Mutex::new(SlotRuntime::default()),
            model: Mutex::new(Resident::default()),
            queries: Permits::default(),
        });
        let retired = current.replace(CurrentRerank {
            rerank: settings.rerank.clone(),
            slot: Arc::clone(&slot),
        });
        drop(current);
        drop(retired);
        SharedReranker { slot, wait: None }
    }
}

pub(super) fn begin_model(
    journal: &Mutex<super::operations::Journal>,
    settings: &Settings,
    reranker: bool,
    kind: &str,
) -> u64 {
    let (model, source, accelerator) = if reranker {
        (
            &settings.rerank.model,
            settings.rerank.source,
            settings.rerank.accelerator,
        )
    } else {
        (
            &settings.embed.model,
            settings.embed.source,
            settings.embed.accelerator,
        )
    };
    let mut journal = lock(journal);
    let id = journal.begin(
        kind,
        "explicit",
        None,
        0,
        Some(model.clone()),
        Some(format!("{} · {:?}", source.as_str(), accelerator)),
        reranker,
        super::operations::model_key(settings, reranker),
    );
    journal.model_settings.insert(id, settings.clone());
    id
}

pub(super) fn finish_model(journal: &Mutex<super::operations::Journal>, id: u64, success: bool) {
    lock(journal).finish(
        id,
        if success { "success" } else { "error" },
        None,
        (!success).then(|| {
            "Не удалось подготовить модель. Проверьте подключение и настройки моделей.".into()
        }),
    );
}

pub(super) struct ModelAttempt(pub Arc<Mutex<super::operations::Journal>>, pub u64);
impl Drop for ModelAttempt {
    fn drop(&mut self) {
        finish_model(&self.0, self.1, false);
    }
}

#[cfg(any(test, feature = "test-support"))]
pub mod fake {
    //! Подделка модели для тестов воркера: считает вызовы и не требует файлов модели.

    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    pub struct Counters {
        pub loads: AtomicUsize,
        pub embed_calls: AtomicUsize,
        pub texts: AtomicUsize,
        pub max_batch: AtomicUsize,
        pub rerank_loads: AtomicUsize,
        /// Попытки загрузки embed, в том числе неудачные.
        pub load_attempts: AtomicUsize,
    }

    pub struct FakeProvider {
        pub counters: Arc<Counters>,
        /// Имя «модели»: меняется в тестах, чтобы отпечаток сменился.
        pub model: Mutex<String>,
        pub fail_load: bool,
        /// Грузится «долго»: поиск запускает загрузку в фоне (`ModelProvider::background_load`).
        pub background: bool,
        /// Сколько «грузится» модель.
        pub load_delay: std::time::Duration,
        /// Файлы «на диске»: ход скачивания 100 %, модель только грузится в память.
        pub files_on_disk: bool,
        /// Сколько «грузится» rerank-модель сверх `load_delay`.
        pub rerank_load_delay: std::time::Duration,
    }

    impl FakeProvider {
        pub fn new(model: &str) -> Arc<Self> {
            Arc::new(Self::plain(model))
        }

        pub fn plain(model: &str) -> Self {
            Self {
                counters: Arc::new(Counters::default()),
                model: Mutex::new(model.to_string()),
                fail_load: false,
                background: false,
                load_delay: std::time::Duration::ZERO,
                files_on_disk: false,
                rerank_load_delay: std::time::Duration::ZERO,
            }
        }

        pub fn set_model(&self, model: &str) {
            *lock(&self.model) = model.to_string();
        }
    }

    fn fake_fingerprint(model: &str) -> ModelFingerprint {
        ModelFingerprint {
            source: "builtin".into(),
            model: model.into(),
            dim: 3,
            doc_prefix: String::new(),
        }
    }

    struct FakeEmbedder {
        fingerprint: ModelFingerprint,
        counters: Arc<Counters>,
    }

    impl Embedder for FakeEmbedder {
        fn fingerprint(&self) -> &ModelFingerprint {
            &self.fingerprint
        }

        fn embed(&mut self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
            self.counters.embed_calls.fetch_add(1, Ordering::SeqCst);
            self.counters.texts.fetch_add(texts.len(), Ordering::SeqCst);
            self.counters
                .max_batch
                .fetch_max(texts.len(), Ordering::SeqCst);
            Ok(texts
                .iter()
                .map(|text| {
                    let len = text.chars().count() as f32;
                    vec![len, 1.0, (len * 0.37).sin()]
                })
                .collect())
        }
    }

    /// Оценивает документ по числу слов запроса в нём.
    struct FakeReranker;

    impl Reranker for FakeReranker {
        fn rerank(&mut self, query: &str, documents: &[&str]) -> Result<Vec<f32>, RerankError> {
            let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
            Ok(documents
                .iter()
                .map(|document| {
                    let text = document.to_lowercase();
                    let hits = words
                        .iter()
                        .filter(|word| text.contains(word.as_str()))
                        .count();
                    0.1 + 0.8 * hits as f32 / words.len().max(1) as f32
                })
                .collect())
        }
    }

    impl ModelProvider for FakeProvider {
        fn background_load(&self, _settings: &Settings, _reranker: bool) -> bool {
            self.background
        }

        fn download_percent(&self, _id: &str, _settings: &Settings) -> Option<u8> {
            self.files_on_disk.then_some(100)
        }

        fn load_reranker(
            &self,
            _settings: &Settings,
        ) -> Result<Box<dyn Reranker + Send>, RerankError> {
            if self.fail_load {
                return Err(RerankError::Load("нет файлов модели".into()));
            }
            std::thread::sleep(self.load_delay + self.rerank_load_delay);
            self.counters.rerank_loads.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(FakeReranker))
        }

        fn fingerprint(&self, _settings: &Settings) -> Result<ModelFingerprint, EmbedError> {
            Ok(fake_fingerprint(&lock(&self.model)))
        }

        fn load(&self, _settings: &Settings) -> Result<Box<dyn Embedder + Send>, EmbedError> {
            self.counters.load_attempts.fetch_add(1, Ordering::SeqCst);
            if self.fail_load {
                return Err(EmbedError::Load("нет файлов модели".into()));
            }
            std::thread::sleep(self.load_delay);
            self.counters.loads.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(FakeEmbedder {
                fingerprint: fake_fingerprint(&lock(&self.model)),
                counters: Arc::clone(&self.counters),
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::FakeProvider;
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn builtin_ignores_http_options_without_allocating_duplicate_sessions() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let initial = settings();
        let mut old_embed = models.embedder(&initial).unwrap();
        let mut old_rerank = models.reranker(&initial);
        let before = old_embed.embed_query("same query").unwrap();
        let scores = old_rerank.rerank("q", &["d"]).unwrap();
        let mut other_project = initial.clone();
        other_project.embed.base_url = Some("http://localhost:1234/v1".into());
        other_project.embed.api_key_name = Some("unused-key-reference".into());
        other_project.embed.api_key_env = Some("UNUSED_KEY_REFERENCE".into());
        other_project.embed.batch_size = 1;
        other_project.rerank.base_url = other_project.embed.base_url.clone();
        other_project.rerank.api_key_name = other_project.embed.api_key_name.clone();
        other_project.rerank.api_key_env = other_project.embed.api_key_env.clone();
        other_project.rerank.enabled = !initial.rerank.enabled;
        let mut embed = models.embedder(&other_project).unwrap();
        let mut rerank = models.reranker(&other_project);
        assert!(Arc::ptr_eq(old_embed.slot(), embed.slot()));
        assert!(Arc::ptr_eq(old_rerank.slot(), rerank.slot()));
        assert_eq!(embed.embed_query("same query").unwrap(), before);
        assert_eq!(rerank.rerank("q", &["d"]).unwrap(), scores);
        // Alternating status/project requests must not replace the resident slot either.
        assert_eq!(models.runtime(&initial).unwrap().embed.state, "ready");
        old_embed.embed_query("still active").unwrap();
        old_rerank.rerank("q", &["d"]).unwrap();
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn external_session_options_still_replace_the_correct_slot() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut config = settings();
        config.embed.source = ModelSource::Remote;
        config.rerank.source = ModelSource::Remote;
        let mut embed = models.embedder(&config).unwrap();
        let rerank = models.reranker(&config);
        embed.prepare().unwrap();
        rerank.prepare().unwrap();
        config.embed.batch_size += 1;
        let mut changed = models.embedder(&config).unwrap();
        assert!(!Arc::ptr_eq(embed.slot(), changed.slot()));
        assert!(Arc::ptr_eq(rerank.slot(), models.reranker(&config).slot()));
        changed.prepare().unwrap();
        config.rerank.api_key_name = Some("different-key-reference".into());
        let new_rerank = models.reranker(&config);
        assert!(!Arc::ptr_eq(rerank.slot(), new_rerank.slot()));
        assert!(Arc::ptr_eq(
            changed.slot(),
            models.embedder(&config).unwrap().slot()
        ));
        new_rerank.prepare().unwrap();
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 2);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn download_uses_artifact_api_without_creating_an_inference_session() {
        struct FilesOnly;
        impl ModelProvider for FilesOnly {
            fn fingerprint(&self, _: &Settings) -> Result<ModelFingerprint, EmbedError> {
                Ok(bars_core::models::bge_m3_fingerprint())
            }
            fn load(&self, _: &Settings) -> Result<Box<dyn Embedder + Send>, EmbedError> {
                panic!("artifact download must not create a model")
            }
            fn download(&self, _: &Settings, _: bool) -> Result<(), ModelFailure> {
                Ok(())
            }
        }
        let models = Models::new(Arc::new(FilesOnly));
        models.download(&settings(), false).unwrap();
        assert!(!models.embedder(&settings()).unwrap().slot().is_loaded());
        assert!(models.loading_ids().is_empty());
    }

    fn settings() -> Settings {
        Settings::resolve(&Default::default(), &Default::default())
    }

    #[test]
    fn idle_sessions_reload_with_same_results_and_runtime_resets() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let config = settings();
        let mut embed = models.embedder(&config).unwrap();
        let mut rerank = models.reranker(&config);
        let vector = embed.embed_query("борщ").unwrap();
        let scores = rerank.rerank("борщ", &["борщ", "очередь"]).unwrap();
        models.release_idle(true, Duration::ZERO, Duration::ZERO);
        assert!(!embed.slot().is_loaded());
        assert!(!rerank.slot().is_loaded());
        let runtime = models.runtime(&config).unwrap();
        assert_eq!(runtime.embed.state, "unloaded");
        assert_eq!(runtime.rerank.state, "unloaded");
        assert_eq!(embed.embed_query("борщ").unwrap(), vector);
        assert_eq!(rerank.rerank("борщ", &["борщ", "очередь"]).unwrap(), scores);
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 2);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn shared_models_remember_the_wait_for_the_model_mutex() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut embed = models.embedder(&settings()).unwrap();
        let mut rerank = models.reranker(&settings());
        assert!(embed.query_wait().is_none());
        assert!(rerank.wait().is_none());
        embed.embed_query("борщ").unwrap();
        rerank.rerank("борщ", &["борщ"]).unwrap();
        assert!(embed.query_wait().is_some());
        assert!(rerank.wait().is_some());
    }

    #[test]
    fn disabled_rerank_waits_for_busy_slot_and_keeps_embed() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut embed = models.embedder(&settings()).unwrap();
        let rerank = models.reranker(&settings());
        embed.prepare().unwrap();
        rerank.prepare().unwrap();
        let busy = lock(&rerank.slot.model);
        models.release_idle(false, Duration::MAX, Duration::MAX);
        assert!(busy.model.is_some());
        drop(busy);
        models.release_idle(false, Duration::MAX, Duration::MAX);
        assert!(embed.slot().is_loaded());
        assert!(!rerank.slot().is_loaded());
    }

    #[test]
    fn enabled_toggle_keeps_the_slot_for_background_retirement() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut settings = settings();
        settings.rerank.enabled = true;
        let old = models.reranker(&settings);
        old.prepare().unwrap();
        settings.rerank.enabled = false;
        let disabled = models.reranker(&settings);
        assert!(Arc::ptr_eq(old.slot(), disabled.slot()));
        assert!(disabled.slot().is_loaded());
        models.release_idle(false, Duration::MAX, Duration::MAX);
        assert!(!disabled.slot().is_loaded());
    }

    #[test]
    fn reaper_does_not_overlap_an_existing_load() {
        let models = Models::new(FakeProvider::new("m1"));
        let rerank = models.reranker(&settings());
        rerank.prepare().unwrap();
        let loading = lock(&models.loads.gate);
        models.release_idle(false, Duration::ZERO, Duration::ZERO);
        assert!(rerank.slot.is_loaded());
        drop(loading);
        models.release_idle(false, Duration::ZERO, Duration::ZERO);
        assert!(!rerank.slot.is_loaded());
    }

    #[test]
    fn status_does_not_refresh_idle_but_inference_completion_does() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut rerank = models.reranker(&settings());
        rerank.prepare().unwrap();
        let old = Instant::now() - Duration::from_secs(60);
        lock(&rerank.slot.model).last_used = old;
        models.runtime(&settings());
        assert_eq!(lock(&rerank.slot.model).last_used, old);
        rerank.rerank("q", &["d"]).unwrap();
        assert!(lock(&rerank.slot.model).last_used > old);
        models.release_idle(true, Duration::MAX, Duration::from_secs(30));
        assert!(rerank.slot().is_loaded());
        lock(&rerank.slot.model).last_used = old;
        models.release_idle(true, Duration::MAX, Duration::from_secs(30));
        assert!(!rerank.slot().is_loaded());
    }

    #[test]
    fn reaper_leaves_old_readers_and_remote_models_alone() {
        let models = Models::new(FakeProvider::new("m1"));
        let old = models.reranker(&settings());
        old.prepare().unwrap();
        let mut changed = settings();
        changed.rerank.source = ModelSource::Remote;
        let new = models.reranker(&changed);
        new.prepare().unwrap();
        models.release_idle(false, Duration::ZERO, Duration::ZERO);
        assert!(old.slot().is_loaded());
        assert!(new.slot().is_loaded());
        assert!(!Arc::ptr_eq(old.slot(), new.slot()));
    }

    #[test]
    fn concurrent_queries_after_eviction_load_once() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let rerank = models.reranker(&settings());
        rerank.prepare().unwrap();
        models.release_idle(true, Duration::ZERO, Duration::ZERO);
        let start = Arc::new(std::sync::Barrier::new(3));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let mut rerank = rerank.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    rerank.rerank("борщ", &["борщ", "очередь"]).unwrap()
                })
            })
            .collect();
        start.wait();
        let scores: Vec<_> = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(scores[0], scores[1]);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn failed_reload_keeps_slot_empty_and_can_be_retried() {
        struct ZeroReranker;
        impl Reranker for ZeroReranker {
            fn rerank(&mut self, _: &str, documents: &[&str]) -> Result<Vec<f32>, RerankError> {
                Ok(vec![0.0; documents.len()])
            }
        }
        let loads = Arc::new(AtomicUsize::new(0));
        let counter = loads.clone();
        let mut rerank = SharedReranker {
            slot: Arc::new(RerankSlot {
                retirement: Arc::new(Retirement::new(Arc::default())),
                loader: Box::new(move || {
                    if counter.fetch_add(1, Ordering::SeqCst) == 1 {
                        Err(RerankError::Load("injected reload failure".into()))
                    } else {
                        Ok(Box::new(ZeroReranker))
                    }
                }),
                model: Mutex::new(Resident::default()),
                runtime: Mutex::new(SlotRuntime::default()),
                queries: Permits::default(),
            }),
            wait: None,
        };
        rerank.prepare().unwrap();
        drop(take_idle(
            &rerank.slot.model,
            Instant::now(),
            Duration::ZERO,
            || {},
        ));
        assert!(rerank.rerank("q", &["d"]).is_err());
        assert!(!rerank.slot.is_loaded());
        assert_eq!(lock(&rerank.slot.runtime).state, "failed");
        assert_eq!(rerank.rerank("q", &["d"]).unwrap(), vec![0.0]);
        assert_eq!(lock(&rerank.slot.runtime).state, "ready");
        assert_eq!(loads.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn stage17_devices_replace_only_their_own_slots_and_keep_active_readers() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut config = settings();
        let mut embed = models.embedder(&config).unwrap();
        let mut rerank = models.reranker(&config);
        embed.embed_query("before").unwrap();
        rerank.rerank("q", &["d"]).unwrap();
        let old_embed = embed.slot().clone();
        let old_rerank = rerank.slot().clone();
        config.rerank.accelerator = Accelerator::Cpu;
        let unchanged = models.embedder(&config).unwrap();
        assert!(Arc::ptr_eq(&old_embed, unchanged.slot()));
        let mut changed = models.reranker(&config);
        assert!(!Arc::ptr_eq(&old_rerank, changed.slot()));
        changed.rerank("q", &["d"]).unwrap();
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 2);
        config.embed.accelerator = Accelerator::Cpu;
        let mut new_embed = models.embedder(&config).unwrap();
        assert!(!Arc::ptr_eq(&old_embed, new_embed.slot()));
        assert!(Arc::ptr_eq(changed.slot(), models.reranker(&config).slot()));
        new_embed.embed_query("after").unwrap();
        embed.embed_query("old reader still works").unwrap();
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 2);
        let _busy = lock(&new_embed.slot.model);
        let started = std::time::Instant::now();
        let runtime = models.runtime(&config).unwrap();
        assert_eq!(runtime.embed.state, "ready");
        assert!(started.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn stage17_external_device_preference_does_not_replace_a_slot() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut config = settings();
        config.embed.source = ModelSource::LocalOpenai;
        config.rerank.source = ModelSource::Remote;
        let embed = models.embedder(&config).unwrap();
        let rerank = models.reranker(&config);
        config.embed.accelerator = Accelerator::Cpu;
        config.rerank.accelerator = Accelerator::Cpu;
        assert!(Arc::ptr_eq(
            embed.slot(),
            models.embedder(&config).unwrap().slot()
        ));
        assert!(Arc::ptr_eq(rerank.slot(), models.reranker(&config).slot()));
    }

    #[test]
    fn stage17_old_loader_cannot_publish_into_a_new_slot() {
        let provider = Arc::new(FakeProvider {
            load_delay: Duration::from_millis(100),
            ..FakeProvider::plain("m1")
        });
        let models = Models::new(provider);
        let mut config = settings();
        let mut old = models.embedder(&config).unwrap();
        let slot = old.slot().clone();
        let loading = std::thread::spawn(move || old.prepare().unwrap());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while lock(&slot.runtime).state != "loading" {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        config.embed.accelerator = Accelerator::Cpu;
        let mut new = models.embedder(&config).unwrap();
        loading.join().unwrap();
        assert_eq!(models.runtime(&config).unwrap().embed.state, "unloaded");
        new.prepare().unwrap();
        assert_eq!(models.runtime(&config).unwrap().embed.state, "ready");
    }

    #[test]
    fn model_is_not_loaded_until_the_first_embedding() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut embedder = models.embedder(&settings()).unwrap();
        assert_eq!(embedder.fingerprint().model, "m1");
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 0);
        assert!(!embedder.slot().is_loaded());

        embedder.embed(&["a"]).unwrap();
        embedder.embed(&["b"]).unwrap();
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
        assert!(embedder.slot().is_loaded());
    }

    #[test]
    fn embedding_goes_in_batches_of_four_and_keeps_order() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut embedder = models.embedder(&settings()).unwrap();

        let texts = [
            "ccc", "a", "bbbbbb", "dd", "eeeee", "ffffffff", "g", "hhhh", "iiiiiii",
        ];
        let vectors = embedder.embed(&texts).unwrap();

        assert_eq!(vectors.len(), texts.len());
        for (text, vector) in texts.iter().zip(&vectors) {
            assert_eq!(vector[0], text.chars().count() as f32, "порядок сохранён");
        }
        assert_eq!(
            provider.counters.max_batch.load(Ordering::SeqCst),
            BATCH_SIZE
        );
        assert_eq!(provider.counters.embed_calls.load(Ordering::SeqCst), 3);
        assert_eq!(provider.counters.texts.load(Ordering::SeqCst), 9);
    }

    #[test]
    fn batches_are_ordered_by_characters_not_bytes() {
        // По байтам латиница оказалась бы раньше кириллицы, и пачка из трёх превысила бы предел.
        let latin = "a".repeat(1400);
        let cyrillic = "я".repeat(800);
        let texts = [
            latin.as_str(),
            cyrillic.as_str(),
            latin.as_str(),
            cyrillic.as_str(),
        ];

        let order = length_order(&texts);
        assert_eq!(order, [1, 3, 0, 2]);
        let sorted: Vec<&str> = order.iter().map(|&index| texts[index]).collect();
        let sizes: Vec<usize> = split_batches(&sorted, BATCH_SIZE, Some(BATCH_CHARS))
            .iter()
            .map(|batch| batch.len())
            .collect();
        assert_eq!(sizes, [2, 2]);
    }

    #[test]
    fn query_gets_the_model_between_batches() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut embedder = models.embedder(&settings()).unwrap();
        let mut other = embedder.clone();

        // Мьютекс не держится между вызовами: запрос проходит сразу после пачки.
        embedder.embed(&["a", "b", "c", "d", "e"]).unwrap();
        let query = other.embed_query("запрос").unwrap();
        assert_eq!(query[0], 6.0);
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn batches_are_cut_by_count_and_by_padded_size() {
        let short = "a".repeat(100);
        let mid = "b".repeat(1_000);
        let long = "c".repeat(4_000);
        let texts = [
            short.as_str(),
            short.as_str(),
            mid.as_str(),
            mid.as_str(),
            mid.as_str(),
            long.as_str(),
            long.as_str(),
        ];
        let sizes = |chars| {
            split_batches(&texts, 4, chars)
                .iter()
                .map(|batch| batch.len())
                .collect::<Vec<_>>()
        };
        assert_eq!(sizes(None), [4, 3]);
        // Три текста с самым длинным в 1 000 символов дают ровно 3 000; четвёртый уже не помещается.
        assert_eq!(sizes(Some(BATCH_CHARS)), [3, 2, 1, 1]);
    }

    #[test]
    fn indexing_batches_yield_to_a_waiting_query() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut indexer = models.embedder(&settings()).unwrap();
        let slot = Arc::clone(indexer.slot());
        indexer.prepare().unwrap();

        // Запрос ждёт модель, занятую «пачкой»: индексация следующую пачку не берёт.
        let guard = lock(&slot.model);
        let mut query = indexer.clone();
        let asking = std::thread::spawn(move || query.embed_query("запрос").unwrap());
        wait_until(|| slot.waiting_queries.load(Ordering::SeqCst) == 1);
        let index_slot = Arc::clone(&slot);
        let indexing = std::thread::spawn(move || {
            let mut embedder = SharedEmbedder::new(index_slot);
            embedder
                .embed(&["a", "b", "c", "d", "e", "f", "g", "h"])
                .unwrap();
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(provider.counters.embed_calls.load(Ordering::SeqCst), 0);
        drop(guard);

        assert_eq!(asking.join().unwrap()[0], 6.0);
        indexing.join().unwrap();
        assert_eq!(provider.counters.texts.load(Ordering::SeqCst), 9);
    }

    #[test]
    fn a_cancelled_query_leaves_the_queue_without_running_the_model() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut query = models.embedder(&settings()).unwrap();
        let slot = Arc::clone(query.slot());
        query.prepare().unwrap();

        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        let guard = lock(&slot.model);
        let asking = std::thread::spawn(move || {
            let _scope = bars_core::search::cancel_scope(flag);
            query.embed_query("запрос").is_err()
        });
        wait_until(|| slot.waiting_queries.load(Ordering::SeqCst) == 1);
        cancel.store(true, Ordering::SeqCst);
        drop(guard);

        assert!(asking.join().unwrap());
        assert_eq!(slot.waiting_queries.load(Ordering::SeqCst), 0);
        assert_eq!(provider.counters.embed_calls.load(Ordering::SeqCst), 0);
    }

    /// Удалённая модель: считает копиями, каждый вызов отмечается и ждёт разрешения выйти.
    #[derive(Clone)]
    struct RemoteFake {
        fingerprint: ModelFingerprint,
        running: Arc<AtomicUsize>,
        calls: Arc<AtomicUsize>,
        release: Arc<std::sync::atomic::AtomicBool>,
    }

    impl RemoteFake {
        fn hold(&self) {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.running.fetch_add(1, Ordering::SeqCst);
            wait_until(|| self.release.load(Ordering::SeqCst));
            self.running.fetch_sub(1, Ordering::SeqCst);
        }
    }

    impl Embedder for RemoteFake {
        fn fingerprint(&self) -> &ModelFingerprint {
            &self.fingerprint
        }
        fn prepare(&mut self) -> Result<(), EmbedError> {
            self.fingerprint.dim = 2;
            Ok(())
        }
        fn fork(&self) -> Option<Box<dyn Embedder + Send>> {
            Some(Box::new(self.clone()))
        }
        fn embed(&mut self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
            self.hold();
            Ok(vec![vec![1.0, 0.0]; texts.len()])
        }
    }

    impl ModelProvider for RemoteFake {
        fn fingerprint(&self, _: &Settings) -> Result<ModelFingerprint, EmbedError> {
            Ok(self.fingerprint.clone())
        }
        fn load(&self, _: &Settings) -> Result<Box<dyn Embedder + Send>, EmbedError> {
            Ok(Box::new(self.clone()))
        }
    }

    fn remote_fake(released: bool) -> (RemoteFake, Settings) {
        let fake = RemoteFake {
            fingerprint: remote_fingerprint("remote", "m"),
            running: Arc::default(),
            calls: Arc::default(),
            release: Arc::new(std::sync::atomic::AtomicBool::new(released)),
        };
        let mut config = settings();
        config.embed.source = ModelSource::Remote;
        (fake, config)
    }

    #[test]
    fn remote_queries_run_together_and_do_not_wait_for_an_indexing_batch() {
        let (fake, config) = remote_fake(false);
        let models = Models::new(Arc::new(fake.clone()));
        let mut embedder = models.embedder(&config).unwrap();
        embedder.prepare().unwrap();
        assert_eq!(Embedder::fingerprint(&embedder).dim, 2);

        let mut indexer = embedder.clone();
        let batch = std::thread::spawn(move || indexer.embed(&["документ"]).unwrap());
        wait_until(|| fake.running.load(Ordering::SeqCst) == 1);
        let queries: Vec<_> = (0..REMOTE_QUERIES + 1)
            .map(|number| {
                let mut query = embedder.clone();
                std::thread::spawn(move || query.embed_query(&format!("запрос {number}")).unwrap())
            })
            .collect();
        // Пачка и REMOTE_QUERIES запросов идут сразу, лишний запрос ждёт места.
        wait_until(|| fake.running.load(Ordering::SeqCst) == 1 + REMOTE_QUERIES);
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(fake.running.load(Ordering::SeqCst), 1 + REMOTE_QUERIES);
        // Размерность известна и при занятой модели.
        assert_eq!(models.embedder(&config).unwrap().fingerprint.dim, 2);

        fake.release.store(true, Ordering::SeqCst);
        batch.join().unwrap();
        for query in queries {
            assert_eq!(query.join().unwrap(), vec![1.0, 0.0]);
        }
    }

    #[test]
    fn a_repeated_remote_query_is_answered_from_memory() {
        let (fake, config) = remote_fake(true);
        let models = Models::new(Arc::new(fake.clone()));
        for text in ["а", "б", "а"] {
            let mut query = models.embedder(&config).unwrap();
            assert_eq!(query.embed_query(text).unwrap(), vec![1.0, 0.0]);
        }
        assert_eq!(fake.calls.load(Ordering::SeqCst), 2);
        let mut query = models.embedder(&config).unwrap();
        for number in 0..RECENT_QUERIES {
            query.embed_query(&number.to_string()).unwrap();
        }
        query.embed_query("а").unwrap();
        assert_eq!(fake.calls.load(Ordering::SeqCst), 3 + RECENT_QUERIES);
    }

    #[test]
    fn a_batch_already_waiting_for_the_lock_rechecks_query_priority() {
        let models = Models::new(FakeProvider::new("m1"));
        let mut indexer = models.embedder(&settings()).unwrap();
        indexer.prepare().unwrap();
        let slot = Arc::clone(indexer.slot());
        // with() уже проверил очередь; run() всё ещё должен её проверить под замком.
        slot.waiting_queries.store(1, Ordering::SeqCst);
        let batch_slot = Arc::clone(&slot);
        let (tx, rx) = std::sync::mpsc::channel();
        let batch = std::thread::spawn(move || {
            batch_slot
                .run(|_| {
                    tx.send(()).unwrap();
                    Ok(())
                })
                .unwrap();
        });
        let admitted = rx.recv_timeout(Duration::from_millis(100));
        slot.waiting_queries.store(0, Ordering::SeqCst);
        batch.join().unwrap();
        assert!(
            matches!(admitted, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
            "пачка обошла ожидающий запрос"
        );
        rx.recv_timeout(Duration::from_secs(1)).unwrap();
    }

    #[test]
    fn same_settings_share_one_slot_and_a_new_model_replaces_it() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let first = models.embedder(&settings()).unwrap();
        let again = models.embedder(&settings()).unwrap();
        assert!(Arc::ptr_eq(first.slot(), again.slot()));

        provider.set_model("m2");
        let second = models.embedder(&settings()).unwrap();
        assert!(!Arc::ptr_eq(first.slot(), second.slot()));
        assert_eq!(second.fingerprint().model, "m2");

        // Старая модель живёт, пока её держит первый; у менеджера её больше нет.
        drop(again);
        assert_eq!(Arc::strong_count(first.slot()), 1);
    }

    fn background_provider(delay_ms: u64) -> Arc<FakeProvider> {
        Arc::new(FakeProvider {
            background: true,
            load_delay: std::time::Duration::from_millis(delay_ms),
            ..FakeProvider::plain("m1")
        })
    }

    fn wait_until(mut done: impl FnMut() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        panic!("не дождались");
    }

    #[test]
    fn search_does_not_wait_for_a_model_that_is_loading() {
        let provider = background_provider(300);
        let models = Models::new(provider.clone());

        let started = std::time::Instant::now();
        assert_eq!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { percent: 0 }
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(250));
        wait_until(|| models.loading_ids().contains("BAAI/bge-m3"));
        // Второй поиск не запускает вторую загрузку и тоже отвечает сразу.
        assert!(matches!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { .. }
        ));

        wait_until(|| models.embed_readiness(&settings()).unwrap() == Readiness::Ready);
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
        assert!(models.loading_ids().is_empty());
    }

    #[test]
    fn a_loaded_model_busy_with_a_batch_is_ready_not_loading() {
        // ISS-18: индексация держит загруженную модель на пачке — поиск видит готовую модель
        // и встаёт в очередь перед следующей пачкой, а не отвечает `model_loading`.
        let provider = background_provider(0);
        let models = Models::new(provider.clone());
        let mut embedder = models.embedder(&settings()).unwrap();
        embedder.prepare().unwrap();
        let reranker = models.reranker(&settings());
        reranker.prepare().unwrap();

        let embed_batch = lock(&embedder.slot().model);
        let rerank_call = lock(&reranker.slot().model);
        assert_eq!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Ready
        );
        assert_eq!(models.rerank_readiness(&settings()), Readiness::Ready);
        drop(embed_batch);
        drop(rerank_call);
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 1);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn download_and_search_load_share_one_lock_and_one_load_at_a_time() {
        let provider = background_provider(200);
        let models = Arc::new(Models::new(provider.clone()));
        let downloader = {
            let models = Arc::clone(&models);
            std::thread::spawn(move || models.download(&settings(), false))
        };
        wait_until(|| models.loading_ids().contains("BAAI/bge-m3"));

        let started = std::time::Instant::now();
        assert!(matches!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { .. }
        ));
        assert!(started.elapsed() < std::time::Duration::from_millis(150));

        downloader.join().unwrap().unwrap();
        wait_until(|| models.embed_readiness(&settings()).unwrap() == Readiness::Ready);
        assert_eq!(provider.counters.loads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn failed_background_load_is_reported_to_the_next_search() {
        let provider = Arc::new(FakeProvider {
            background: true,
            fail_load: true,
            ..FakeProvider::plain("m1")
        });
        let models = Models::new(provider);
        assert!(matches!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { .. }
        ));
        wait_until(|| {
            matches!(
                models.embed_readiness(&settings()).unwrap(),
                Readiness::Failed(_)
            )
        });
    }

    fn failing_provider() -> Arc<FakeProvider> {
        Arc::new(FakeProvider {
            background: true,
            fail_load: true,
            ..FakeProvider::plain("m1")
        })
    }

    #[test]
    fn failed_load_is_not_retried_during_the_pause_and_retry_resets_it() {
        // ISS-71: ответы не чередуются `provider_error` / `model_loading`, а загрузка не
        // запускается заново, пока длится пауза.
        let provider = failing_provider();
        let models = Models::new(provider.clone());
        let attempts = || provider.counters.load_attempts.load(Ordering::SeqCst);
        assert!(matches!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { .. }
        ));
        wait_until(|| !models.loading_ids().contains("BAAI/bge-m3") && attempts() == 1);
        for _ in 0..5 {
            assert!(matches!(
                models.embed_readiness(&settings()).unwrap(),
                Readiness::Failed(_)
            ));
        }
        assert_eq!(attempts(), 1);
        assert!(models.loading_ids().is_empty());

        // «Повторить»: следующий поиск грузит сразу.
        models.reset_pauses();
        assert!(matches!(
            models.embed_readiness(&settings()).unwrap(),
            Readiness::Loading { .. }
        ));
        wait_until(|| attempts() == 2 && models.loading_ids().is_empty());
    }

    #[test]
    fn pause_grows_with_each_failure_and_expires() {
        let loads = Loads::default();
        let begin = Instant::now();
        let failure = || ModelFailure::from_library("нет файлов модели".to_string());
        let secs = Duration::from_secs;
        assert_eq!(
            [1, 2, 3, 4, 5, 6, 40].map(retry_pause),
            [30, 60, 120, 240, 300, 300, 300].map(secs)
        );

        loads.fail_at("m", failure(), begin);
        assert!(loads.pending_failure_at("m", begin + secs(29)).is_some());
        assert!(loads.pending_failure_at("m", begin + secs(30)).is_none());
        // Вторая неудача подряд — пауза 60 с от её момента.
        loads.fail_at("m", failure(), begin + secs(31));
        assert!(loads.pending_failure_at("m", begin + secs(90)).is_some());
        assert!(loads.pending_failure_at("m", begin + secs(91)).is_none());
        // Успех или «Повторить» обнуляют счёт: пауза снова 30 с.
        loads.clear_failure("m");
        loads.fail_at("m", failure(), begin + secs(100));
        assert!(loads.pending_failure_at("m", begin + secs(129)).is_some());
        assert!(loads.pending_failure_at("m", begin + secs(130)).is_none());
    }

    #[test]
    fn simultaneous_searches_start_one_background_load() {
        let loads = Arc::new(Loads::default());
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let claims: Vec<_> = (0..8)
            .map(|_| {
                let (loads, barrier) = (Arc::clone(&loads), Arc::clone(&barrier));
                std::thread::spawn(move || {
                    barrier.wait();
                    Loads::claim(&loads, "m")
                })
            })
            .collect();
        let claims: Vec<_> = claims
            .into_iter()
            .filter_map(|claim| claim.join().unwrap())
            .collect();
        assert_eq!(claims.len(), 1);
        assert!(lock(&loads.active).contains_key("m"));
        drop(claims);
        assert!(lock(&loads.active).is_empty());
    }

    #[test]
    fn rerank_loads_in_the_background_too() {
        let provider = background_provider(100);
        let models = Models::new(provider.clone());
        assert!(matches!(
            models.rerank_readiness(&settings()),
            Readiness::Loading { .. }
        ));
        wait_until(|| models.rerank_readiness(&settings()) == Readiness::Ready);
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 1);
    }

    use bars_core::models::bge_m3_fingerprint;

    fn provider() -> ConfiguredProvider {
        ConfiguredProvider::with_secrets(
            PathBuf::from("models-not-used"),
            Arc::new(bars_core::secrets::MemorySecrets::default()),
        )
    }

    #[test]
    fn provider_knows_every_builtin_model_and_its_fingerprint_without_loading() {
        let provider = provider();
        assert_eq!(
            provider.fingerprint(&settings()).unwrap(),
            bge_m3_fingerprint()
        );
        for model in bars_core::models::builtin_models() {
            let mut chosen = settings();
            chosen.embed.model = model.id.to_string();
            assert_eq!(provider.fingerprint(&chosen).unwrap(), model.fingerprint());
        }

        let mut unknown = settings();
        unknown.embed.model = "qwen3".into();
        assert!(matches!(
            provider.fingerprint(&unknown),
            Err(EmbedError::Load(_))
        ));
    }

    #[test]
    fn external_models_get_a_fingerprint_with_unknown_dimension() {
        let provider = provider();
        let mut remote = settings();
        remote.embed.source = ModelSource::Remote;
        remote.embed.model = "text-embedding-3-small".into();
        let fingerprint = provider.fingerprint(&remote).unwrap();
        assert_eq!(fingerprint.source, "remote");
        assert_eq!(fingerprint.dim, 0);
        // Источник входит в отпечаток: тот же адрес как локальный — другая модель для Т-25.
        remote.embed.source = ModelSource::LocalOpenai;
        assert_eq!(
            provider.fingerprint(&remote).unwrap().source,
            "local-openai"
        );
    }

    #[test]
    fn external_embed_without_base_url_is_a_load_error() {
        let mut remote = settings();
        remote.embed.source = ModelSource::LocalOpenai;
        remote.embed.model = "m".into();
        let error = provider().load(&remote).err().expect("ошибка загрузки");
        assert!(error.to_string().contains("base_url"), "{error}");
    }

    #[test]
    fn batch_size_is_four_for_builtin_and_from_settings_for_external() {
        let provider = provider();
        assert_eq!(provider.batch_size(&settings()), BATCH_SIZE);
        let mut remote = settings();
        remote.embed.source = ModelSource::Remote;
        remote.embed.batch_size = 17;
        assert_eq!(provider.batch_size(&remote), 17);
    }

    #[test]
    fn rerank_model_is_loaded_lazily_and_shared_until_settings_change() {
        let provider = FakeProvider::new("m1");
        let models = Models::new(provider.clone());
        let mut reranker = models.reranker(&settings());
        assert!(!reranker.slot().is_loaded());
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 0);

        let scores = reranker
            .rerank("борщ", &["рецепт борща", "очередь"])
            .unwrap();
        assert!(scores[0] > scores[1]);
        reranker.rerank("борщ", &["x"]).unwrap();
        assert_eq!(provider.counters.rerank_loads.load(Ordering::SeqCst), 1);

        let again = models.reranker(&settings());
        assert!(Arc::ptr_eq(reranker.slot(), again.slot()));
        let mut changed = settings();
        changed.rerank.model = "другой".into();
        let other = models.reranker(&changed);
        assert!(!Arc::ptr_eq(reranker.slot(), other.slot()));
    }

    #[test]
    fn rerank_that_cannot_load_is_an_error_from_the_call() {
        let provider = Arc::new(FakeProvider {
            fail_load: true,
            ..FakeProvider::plain("m1")
        });
        let models = Models::new(provider);
        let mut reranker = models.reranker(&settings());
        assert!(matches!(
            reranker.rerank("q", &["d"]),
            Err(RerankError::Load(_))
        ));
    }
}
