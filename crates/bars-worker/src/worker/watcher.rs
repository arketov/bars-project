//! Слежение за файлами проекта (`docs/architecture/worker.md`, `docs/indexing/updates.md`, Т-10).
//!
//! `notify` смотрит корень документации рекурсивно, события копятся в `notify-debouncer-full`
//! (500 мс) и уходят одной пачкой в `sink`. Фильтр отбрасывает всё, чего индексация не видит:
//! не `.md`, имена с точки (кроме `.md`-файлов), `BARS_INSTRUCTION.md`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};

/// Сколько события копятся до пачки.
pub const DEBOUNCE: Duration = Duration::from_millis(500);

/// Файл, который bars кладёт в корень документации сам; его правки не поводом для проверки.
const INSTRUCTION_FILE: &str = "BARS_INSTRUCTION.md";

/// Что слежение сообщает воркеру.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEvent {
    /// Дисковое дерево могло измениться; сигнал до фильтра индексации, включая пустые папки.
    Tree,
    /// Изменились эти файлы (или папки: удаление и переименование папки приходит без списка файлов).
    Files(Vec<PathBuf>),
    /// `notify` сообщил об ошибке: события могли потеряться, проект надо проверить целиком.
    Failed(String),
    /// Система сообщила, что события потеряны (флаг `Rescan`), или пришло событие без путей:
    /// что изменилось, неизвестно, проект надо проверить целиком.
    Rescan,
}

pub type Sink = Arc<dyn Fn(WatchEvent) + Send + Sync>;

/// Живое слежение за одним проектом; снимается, когда значение уничтожено.
pub struct ProjectWatcher {
    _debouncer: Debouncer<RecommendedWatcher, RecommendedCache>,
}

impl ProjectWatcher {
    pub fn start(
        project_root: &Path,
        docs_root: &str,
        debounce: Duration,
        sink: Sink,
    ) -> Result<Self, notify::Error> {
        let docs_dir = project_root.join(docs_root);
        let filter_dir = docs_dir.clone();
        let mut debouncer =
            new_debouncer(
                debounce,
                None,
                move |result: DebounceEventResult| match result {
                    Ok(events) => {
                        let events: Vec<_> = events
                            .into_iter()
                            .filter(|event| !matches!(event.event.kind, EventKind::Access(_)))
                            .collect();
                        // Событие без путей или с флагом `Rescan` не говорит, что изменилось.
                        if events
                            .iter()
                            .any(|event| event.event.need_rescan() || event.event.paths.is_empty())
                        {
                            sink(WatchEvent::Rescan);
                        }
                        if events.iter().any(|event| {
                            event
                                .paths
                                .iter()
                                .any(|path| event_relevant(&filter_dir, path, &event.kind))
                        }) {
                            sink(WatchEvent::Tree);
                        }
                        let mut paths: Vec<PathBuf> = events
                            .into_iter()
                            .flat_map(|event| {
                                event
                                    .paths
                                    .iter()
                                    .filter(|path| {
                                        event_relevant(&filter_dir, path, &event.kind)
                                            && !is_folder_echo(path, &event.kind)
                                    })
                                    .cloned()
                                    .collect::<Vec<_>>()
                            })
                            .collect();
                        paths.sort();
                        paths.dedup();
                        if !paths.is_empty() {
                            sink(WatchEvent::Files(paths));
                        }
                    }
                    Err(errors) => {
                        let message = errors
                            .iter()
                            .map(ToString::to_string)
                            .collect::<Vec<_>>()
                            .join("; ");
                        sink(WatchEvent::Failed(message));
                    }
                },
            )?;
        debouncer.watch(&docs_dir, RecursiveMode::Recursive)?;
        Ok(Self {
            _debouncer: debouncer,
        })
    }
}

/// Может ли изменение по `path` повлиять на индекс.
///
/// Путь без расширения может оказаться папкой: её удаление или переименование меняет набор
/// документов, а `notify` не называет файлы внутри.
pub fn is_relevant(docs_dir: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(docs_dir) else {
        return false;
    };
    let parts: Vec<_> = relative.components().collect();
    let Some((last, folders)) = parts.split_last() else {
        // Сам корень документации.
        return true;
    };
    if folders
        .iter()
        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    {
        return false;
    }
    if folders.is_empty()
        && last
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(INSTRUCTION_FILE)
    {
        return false;
    }
    match Path::new(last.as_os_str()).extension() {
        Some(extension) => extension.eq_ignore_ascii_case("md"),
        // Сама папка с точки: `.bars` меняется от записи SQLite и зациклила бы проверку.
        None => !last.as_os_str().to_string_lossy().starts_with('.'),
    }
}

/// Windows вместе с созданием, переименованием и удалением файла сообщает об изменении его папки.
/// Индексу это не новость, а папка в `Files` запускает сверку без паузы Т-41. Диск читается здесь,
/// а не в [`event_relevant`], и только для событий изменения, прошедших фильтр.
fn is_folder_echo(path: &Path, kind: &EventKind) -> bool {
    use notify::event::ModifyKind;
    matches!(
        kind,
        EventKind::Modify(ModifyKind::Any | ModifyKind::Data(_) | ModifyKind::Metadata(_))
    ) && path.is_dir()
}

/// Исчезнувшую папку нельзя отличить по расширению или is_dir; тип события — без IO.
fn event_relevant(docs: &Path, path: &Path, kind: &EventKind) -> bool {
    if is_relevant(docs, path) {
        return true;
    }
    use notify::event::{CreateKind, ModifyKind, RemoveKind};
    if matches!(
        kind,
        EventKind::Create(CreateKind::File)
            | EventKind::Remove(RemoveKind::File)
            | EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_))
    ) {
        return false;
    }
    let Ok(relative) = path.strip_prefix(docs) else {
        return false;
    };
    !relative
        .components()
        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
        && !relative
            .to_string_lossy()
            .eq_ignore_ascii_case(INSTRUCTION_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc;
    use tempfile::TempDir;

    fn docs() -> PathBuf {
        PathBuf::from("proj").join("docs")
    }

    #[test]
    fn markdown_files_are_relevant() {
        let docs = docs();
        assert!(is_relevant(&docs, &docs.join("a.md")));
        assert!(is_relevant(
            &docs,
            &docs.join("mod").join("deep").join("B.MD")
        ));
        assert!(is_relevant(&docs, &docs.join(".hidden-file.md")));
    }

    #[test]
    fn everything_else_is_not() {
        let docs = docs();
        assert!(!is_relevant(&docs, &docs.join("notes.txt")));
        assert!(!is_relevant(&docs, &docs.join("img").join("pic.png")));
        assert!(!is_relevant(&docs, &docs.join(".git").join("x.md")));
        assert!(!is_relevant(
            &docs,
            &docs.join("a").join(".cache").join("x.md")
        ));
        assert!(!is_relevant(&docs, &docs.join(INSTRUCTION_FILE)));
        assert!(!is_relevant(
            &docs,
            &PathBuf::from("proj").join("src").join("a.md")
        ));
    }

    #[test]
    fn folders_and_the_root_are_relevant() {
        let docs = docs();
        assert!(is_relevant(&docs, &docs));
        assert!(is_relevant(&docs, &docs.join("module")));
        // BARS_INSTRUCTION.md в подпапке — обычный документ.
        assert!(is_relevant(&docs, &docs.join("sub").join(INSTRUCTION_FILE)));
    }

    #[test]
    fn structural_events_keep_dotted_and_deleted_directories_without_following_paths() {
        use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
        let root = docs();
        let folder = root.join("module.v2");
        for kind in [
            EventKind::Create(CreateKind::Folder),
            EventKind::Remove(RemoveKind::Folder),
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            EventKind::Any,
        ] {
            assert!(event_relevant(&root, &folder, &kind));
            assert!(!event_relevant(
                &root,
                &root.join(".hidden").join("module.v2"),
                &kind
            ));
        }
        assert!(!event_relevant(
            &root,
            &root.join("image.png"),
            &EventKind::Create(CreateKind::File)
        ));
        assert!(!is_relevant(&root, &root.join("bars_instruction.MD")));
    }

    #[test]
    fn dotted_entries_of_a_project_root_documentation_are_ignored() {
        use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
        let project = PathBuf::from("proj");
        let root = project.join(".");
        for name in [".bars", ".git", ".worktree", ".bars/index.sqlite-wal"] {
            let path = project.join(name);
            assert!(!is_relevant(&root, &path), "{name}");
            for kind in [
                EventKind::Create(CreateKind::Any),
                EventKind::Remove(RemoveKind::Any),
                EventKind::Modify(ModifyKind::Any),
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                EventKind::Any,
            ] {
                assert!(!event_relevant(&root, &path, &kind), "{name} {kind:?}");
            }
        }
        assert!(is_relevant(&root, &project.join(".notes.md")));
        assert!(is_relevant(&root, &project.join("module")));
    }

    fn collect(rx: &mpsc::Receiver<WatchEvent>, wanted: &Path) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(WatchEvent::Files(paths)) if paths.iter().any(|path| path.ends_with(wanted)) => {
                    return true;
                }
                Ok(_) => {}
                Err(_) => return false,
            }
        }
        false
    }

    #[test]
    fn real_changes_reach_the_sink_in_one_batch() {
        let project = TempDir::new().unwrap();
        fs::create_dir_all(project.path().join("docs")).unwrap();
        let (tx, rx) = mpsc::channel();
        let sink: Sink = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let _watcher =
            ProjectWatcher::start(project.path(), "docs", Duration::from_millis(100), sink)
                .unwrap();

        fs::write(project.path().join("docs").join("ignored.txt"), "x").unwrap();
        fs::write(project.path().join("docs").join("new.md"), "# Новый").unwrap();
        assert!(
            collect(&rx, Path::new("new.md")),
            "правка .md дошла до sink"
        );

        // Файл не из документации событий не даёт.
        while rx.try_recv().is_ok() {}
        fs::write(project.path().join("outside.md"), "x").unwrap();
        assert!(!collect_short(&rx));
    }

    fn collect_short(rx: &mpsc::Receiver<WatchEvent>) -> bool {
        matches!(
            rx.recv_timeout(Duration::from_millis(600)),
            Ok(WatchEvent::Files(_))
        )
    }

    /// ISS-06: сотни файлов разом (агент переложил документацию). Каждый файл либо назван в
    /// пачках событий, либо слежение сказало, что события потеряны: тогда воркер проверит проект.
    #[test]
    fn hundreds_of_files_at_once_are_seen_or_reported_lost() {
        let project = TempDir::new().unwrap();
        let docs = project.path().join("docs");
        fs::create_dir_all(&docs).unwrap();
        let (tx, rx) = mpsc::channel();
        let sink: Sink = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let _watcher =
            ProjectWatcher::start(project.path(), "docs", Duration::from_millis(100), sink)
                .unwrap();

        const FILES: usize = 600;
        for number in 0..FILES {
            let folder = docs.join(format!("module-{}", number % 20));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join(format!("doc-{number}.md")), "# Документ\n").unwrap();
        }

        let mut seen = std::collections::BTreeSet::new();
        let mut lost = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while seen.len() < FILES && !lost {
            let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else {
                break;
            };
            match rx.recv_timeout(left) {
                Ok(WatchEvent::Files(paths)) => {
                    seen.extend(
                        paths
                            .into_iter()
                            .filter(|path| path.extension().is_some_and(|e| e == "md")),
                    );
                }
                Ok(WatchEvent::Rescan | WatchEvent::Failed(_)) => lost = true,
                Ok(WatchEvent::Tree) => {}
                Err(_) => break,
            }
        }
        assert!(
            lost || seen.len() == FILES,
            "увидели {} из {FILES} файлов и не получили сообщения о потере событий",
            seen.len()
        );
    }

    #[test]
    fn only_a_modification_of_an_existing_folder_is_an_echo() {
        use notify::event::{CreateKind, ModifyKind, RenameMode};
        let temp = TempDir::new().unwrap();
        let file = temp.path().join("a.md");
        fs::write(&file, "# А").unwrap();
        let changed = EventKind::Modify(ModifyKind::Any);
        assert!(is_folder_echo(temp.path(), &changed));
        assert!(!is_folder_echo(&file, &changed));
        assert!(!is_folder_echo(&temp.path().join("gone"), &changed));
        for kind in [
            EventKind::Create(CreateKind::Folder),
            EventKind::Create(CreateKind::Any),
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            EventKind::Any,
        ] {
            assert!(!is_folder_echo(temp.path(), &kind), "{kind:?}");
        }
    }

    /// Все пути из пачек `Files` до секунды тишины.
    fn drain(rx: &mpsc::Receiver<WatchEvent>) -> Vec<PathBuf> {
        let mut seen = Vec::new();
        let mut wait = Duration::from_secs(10);
        while let Ok(event) = rx.recv_timeout(wait) {
            if let WatchEvent::Files(paths) = event {
                seen.extend(paths);
                wait = Duration::from_secs(1);
            }
        }
        seen
    }

    fn channel_watcher(project: &Path) -> (ProjectWatcher, mpsc::Receiver<WatchEvent>) {
        let (tx, rx) = mpsc::channel();
        let sink: Sink = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let watcher =
            ProjectWatcher::start(project, "docs", Duration::from_millis(100), sink).unwrap();
        (watcher, rx)
    }

    #[test]
    fn folder_moved_into_the_documentation_is_signalled() {
        let project = TempDir::new().unwrap();
        fs::create_dir_all(project.path().join("docs")).unwrap();
        let outside = project.path().join("moved");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("a.md"), "# А").unwrap();
        let (_watcher, rx) = channel_watcher(project.path());

        fs::rename(&outside, project.path().join("docs").join("moved")).unwrap();
        assert!(collect(&rx, Path::new("moved")));
    }

    #[test]
    fn atomic_save_signals_the_file_and_not_its_folder() {
        let project = TempDir::new().unwrap();
        let module = project.path().join("docs").join("module");
        fs::create_dir_all(&module).unwrap();
        fs::write(module.join("a.md"), "# Было").unwrap();
        let (_watcher, rx) = channel_watcher(project.path());

        let temp = module.join("a.md.tmp");
        fs::write(&temp, "# Стало").unwrap();
        fs::rename(&temp, module.join("a.md")).unwrap();
        let seen = drain(&rx);
        assert!(seen.iter().any(|path| path.ends_with("a.md")), "{seen:?}");
        assert!(
            !seen.iter().any(|path| path.ends_with("module")),
            "{seen:?}"
        );
    }

    #[test]
    fn missing_docs_root_cannot_be_watched() {
        let project = TempDir::new().unwrap();
        let sink: Sink = Arc::new(|_| {});
        assert!(
            ProjectWatcher::start(project.path(), "docs", Duration::from_millis(100), sink)
                .is_err()
        );
    }
}
