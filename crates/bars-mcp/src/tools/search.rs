//! `bars_search` — один поиск, три вида запроса: вопрос (гибридный поиск по индексу),
//! `like` (похожие разделы других документов и входящие ссылки) и `occurrences` (все вхождения
//! строки на диске). Область — произвольные пути-префиксы `in` вместо модулей и файлов.

use super::*;
use serde_json::Value;
use std::hash::{DefaultHasher, Hash, Hasher};

/// Предел вхождений за вызов у воркера (`handler/disk_read.rs`).
const MAX_OCCURRENCE_HITS: usize = 500;

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SearchArgs {
    /// The task question in the user's language, after the subject is clear — not a template like
    /// "step N requirements error". Operators: "exact phrase" (words in a row, required), -word
    /// and -"phrase" (exclude). A query of only exclusions is an error.
    pub query: Option<String>,
    /// Similar sections of other documents plus documents linking to the source: "path:lines"
    /// from a result line (docs/a.md:12-30) or a chunk id. Replaces a manual similar+links pair.
    pub like: Option<String>,
    /// true — find every occurrence of one exact string in saved .md files on disk (a rename, a
    /// complete list, text not yet indexed). query is the string; /pattern/ searches a regex.
    #[serde(default)]
    pub occurrences: bool,
    /// Scope: path prefixes such as features, features/search, adr/0007-one-search-scores.md.
    /// Accepted from the documentation root and from the project root, as printed in results;
    /// nested folders work like top-level ones; several prefixes are unioned. Empty — whole
    /// project. A path with no documents is an error listing the nearest folders.
    #[serde(default)]
    pub r#in: Vec<String>,
    /// How many results to return. occurrences: documents per page (default 20, max 100).
    pub limit: Option<u32>,
    /// occurrences only: a cursor printed by the previous answer — more hits in one document, or
    /// the next documents. Repeat the same query and in with it.
    pub cursor: Option<String>,
    /// Result volume: auto (default, first results in full, the rest as lines and excerpts),
    /// full — every result in full, brief — result lines only.
    pub detail: Option<Detail>,
    /// Service check: usual results, demand is not recorded in New Topics.
    #[serde(default)]
    pub diagnostic: bool,
    pub project: Option<String>,
    /// Worktree of the project: a name from `.git/worktrees/<name>` or an absolute path; "." —
    /// the main checkout. Default: the worktree of the session's cwd. Searches that worktree's
    /// files; like works there too (incoming links come from the main checkout).
    pub wt: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GraphSearchArgs {
    /// The task question in the user's language. Operators: "exact phrase" (required), -word
    /// (exclude). Graph modes keep the same hybrid scoring.
    pub query: Option<String>,
    /// Similar sections of other documents plus documents linking to the source (see the base
    /// bars_search description).
    pub like: Option<String>,
    /// true — every occurrence of one exact string on disk (see the base bars_search description).
    #[serde(default)]
    pub occurrences: bool,
    /// Scope: path prefixes (see the base bars_search description).
    #[serde(default)]
    pub r#in: Vec<String>,
    /// Result volume: auto (default), full or brief.
    pub detail: Option<Detail>,
    /// occurrences only: a cursor printed by the previous answer — more hits in one document, or
    /// the next documents. Repeat the same query and in with it.
    pub cursor: Option<String>,
    /// Service check: usual results, demand is not recorded in New Topics.
    #[serde(default)]
    pub diagnostic: bool,
    pub project: Option<String>,
    /// Worktree of the project: a name from `.git/worktrees/<name>` or an absolute path; "." —
    /// the main checkout. Default: the worktree of the session's cwd. Graph modes answer from the
    /// main checkout with a note.
    pub wt: Option<String>,
    /// hybrid — plain search; mix — plus related sources from the graph (voluminous, set
    /// related_budget); graph — relations instead of fragments. Without mode — the same three
    /// queries as the base bars_search.
    pub mode: Option<bars_graph::RetrievalMode>,
    /// Only for mix and graph: graph traversal budgets.
    #[serde(default)]
    pub graph_budgets: bars_graph::Budgets,
    /// Only for mix: false — without related sources; default true.
    pub include_related: Option<bool>,
    /// Only for mix: byte budget of the related package.
    pub related_budget: Option<u32>,
    pub limit: Option<u32>,
}

impl BarsMcp {
    async fn search_impl(&self, args: SearchArgs, original: Value) -> CallToolResult {
        if args.like.is_some() && (args.query.is_some() || args.occurrences) {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: pass either like, or query (optionally with occurrences=true)",
            )]);
        }
        if args.like.is_none() && args.query.is_none() {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: pass query, like, or occurrences=true with query as the string",
            )]);
        }
        let paths = match scope_paths(&args.r#in) {
            Ok(paths) => paths,
            Err(message) => {
                return CallToolResult::error(vec![ContentBlock::text(message)]);
            }
        };
        if let Some(like) = args.like.clone() {
            let params = bars_protocol::LikeParams {
                target: self.target(args.project, args.wt),
                source: like,
                paths,
                limit: args.limit,
            };
            // Пометка worktree (`worktree_note`) стоит строкой над ответом, как у ссылок.
            return present_noted(
                self.call_noted(&params, Some(&original)).await,
                render::like,
            );
        }
        let Some(query) = args.query.clone() else {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: occurrences=true needs query as the string",
            )]);
        };
        if args.occurrences {
            let (needle, regex) = match strip_regex_slashes(&query) {
                Some(pattern) => (pattern, true),
                None => (query, false),
            };
            let binding = search_binding(&args.project, &args.wt, &needle, regex, &paths);
            let cursor = match parse_cursor(&args.cursor, &binding) {
                Ok(cursor) => cursor,
                Err(message) => {
                    return CallToolResult::error(vec![ContentBlock::text(message)]);
                }
            };
            let params = bars_protocol::DiskTextParams {
                target: self.target(args.project, args.wt),
                query: needle,
                case_sensitive: false,
                regex,
                path_filter: String::new(),
                modules: Vec::new(),
                files: Vec::new(),
                paths,
                limit_docs: args.limit.map(|value| value as usize),
                // Максимум воркера на страницу.
                limit_hits: Some(MAX_OCCURRENCE_HITS),
                path: cursor.path,
                offset: cursor.offset,
                revision: cursor.revision,
                after_path: cursor.after_path,
            };
            return present(
                self.call_observed(&params, Some(&original)).await,
                |output| render::occurrences(output, &binding),
            );
        }
        let params = bars_protocol::SearchParams {
            target: self.target(args.project, args.wt),
            query,
            diagnostic: args.diagnostic,
            modules: Vec::new(),
            files: Vec::new(),
            paths,
            limit: args.limit,
            candidates: None,
            min_score: None,
            wait_models: None,
        };
        let detail = args.detail.unwrap_or_default();
        present(
            self.call_observed(&params, Some(&original)).await,
            |output| render::search(output, detail),
        )
    }

    async fn graph_search_impl(&self, args: GraphSearchArgs, original: Value) -> CallToolResult {
        // Параметры mix при любом mode, кроме mix, отклоняются, а не игнорируются — в том
        // числе без mode, где иначе делегация молча выбросила бы их.
        if (args.include_related.is_some() || args.related_budget.is_some())
            && args.mode != Some(bars_graph::RetrievalMode::Mix)
        {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: include_related/related_budget need mode=mix",
            )]);
        }
        if args.mode.is_none() {
            // Без mode графовая форма ведёт себя как обычная.
            return self
                .search_impl(
                    SearchArgs {
                        query: args.query,
                        like: args.like,
                        occurrences: args.occurrences,
                        r#in: args.r#in,
                        limit: args.limit,
                        cursor: args.cursor,
                        detail: args.detail,
                        diagnostic: args.diagnostic,
                        project: args.project,
                        wt: args.wt,
                    },
                    original,
                )
                .await;
        }
        let paths = match scope_paths(&args.r#in) {
            Ok(paths) => paths,
            Err(message) => {
                return CallToolResult::error(vec![ContentBlock::text(message)]);
            }
        };
        if args.like.is_some() && (args.query.is_some() || args.occurrences) {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: pass either like, or query (optionally with occurrences=true)",
            )]);
        }
        let Some(query) = args.query.clone() else {
            return CallToolResult::error(vec![ContentBlock::text(
                "invalid_params: graph modes need query",
            )]);
        };
        let search = bars_protocol::SearchParams {
            target: self.target(args.project, args.wt),
            query,
            diagnostic: args.diagnostic,
            modules: Vec::new(),
            files: Vec::new(),
            paths,
            limit: args.limit,
            candidates: None,
            min_score: None,
            wait_models: None,
        };
        let params = bars_protocol::GraphSearchParams {
            text: true,
            search,
            mode: args.mode.expect("mode проверен выше"),
            graph_budgets: args.graph_budgets,
            include_related: args.include_related.unwrap_or(true),
            related_budget: args.related_budget,
        };
        present_noted(
            self.call_noted(&params, Some(&original)).await,
            bars_protocol::graph_text::render_graph_search_text,
        )
    }
}

/// "/pattern/" — regex-форма точного поиска; не путать с путями, оканчивающимися на `/`.
fn strip_regex_slashes(query: &str) -> Option<String> {
    let inner = query.strip_prefix('/')?.strip_suffix('/')?;
    (!inner.is_empty() && !inner.contains('/')).then(|| inner.to_string())
}

/// Отпечаток поиска: продолжение списка документов действует только для него.
fn search_binding(
    project: &Option<String>,
    wt: &Option<String>,
    needle: &str,
    regex: bool,
    paths: &[String],
) -> String {
    let mut hasher = DefaultHasher::new();
    (project, wt, needle, regex, paths).hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn parse_cursor(cursor: &Option<String>, binding: &str) -> Result<OccurrencesCursor, &'static str> {
    const FOREIGN: &str =
        "invalid_params: cursor is not from a previous occurrences answer; start without cursor";
    let Some(cursor) = cursor else {
        return Ok(OccurrencesCursor::default());
    };
    let parsed: OccurrencesCursor = serde_json::from_str(cursor).map_err(|_| FOREIGN)?;
    match (&parsed.path, &parsed.after_path) {
        (Some(_), None) if parsed.revision.is_some() && parsed.search.is_none() => Ok(parsed),
        (None, Some(_)) if parsed.revision.is_none() && parsed.offset == 0 => {
            if parsed.search.as_deref() == Some(binding) {
                Ok(parsed)
            } else {
                Err(
                    "invalid_params: cursor belongs to another query or scope; repeat the same query, in, project and wt, or start without cursor",
                )
            }
        }
        _ => Err(FOREIGN),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occurrences_cursor_kinds_do_not_mix() {
        let binding = search_binding(&None, &None, "x", false, &[]);
        let kind = |text: String| parse_cursor(&Some(text), &binding);
        let next = format!(r#"{{"after_path":"docs/a.md","search":"{binding}"}}"#);
        assert_eq!(
            kind(next.clone()).unwrap().after_path.as_deref(),
            Some("docs/a.md")
        );
        let inside = r#"{"path":"docs/a.md","offset":5,"revision":"r"}"#;
        assert_eq!(kind(inside.into()).unwrap().offset, 5);
        let other = search_binding(&None, &None, "y", false, &[]);
        assert!(
            parse_cursor(&Some(next), &other)
                .unwrap_err()
                .contains("another query or scope")
        );
        for bad in [
            "{}",
            "мусор",
            r#"{"path":"docs/a.md","after_path":"docs/a.md"}"#,
            r#"{"owner":"x"}"#,
        ] {
            assert!(kind(bad.into()).is_err(), "{bad}");
        }
    }
}

pub(crate) fn search_router() -> ToolRouter<BarsMcp> {
    BarsMcp::search_tool_router()
}

pub(crate) fn graph_router() -> ToolRouter<BarsMcp> {
    BarsMcp::graph_search_tool_router()
}

#[tool_router(router = search_tool_router)]
impl BarsMcp {
    #[tool(
        name = "bars_search",
        annotations(read_only_hint = true),
        description = "Search project documentation with this instead of Grep or Glob. \
                       One tool, three queries. (1) Question: pass the task question in the \
                       user's language as query; results are scored sections with sources and \
                       lines. (2) Similar: like takes \"path:lines\" from a result line or a \
                       chunk id and returns similar sections of OTHER documents plus documents \
                       linking to the source. (3) Occurrences: occurrences=true finds every \
                       occurrence of one exact string on disk (query is the string, /pattern/ \
                       for regex): pages of up to limit documents (default 20, max 100), 500 \
                       hits, 5 per document; the printed cursors continue the hits of one \
                       document or list the next documents. Narrow the scope with in: path prefixes \
                       (features, features/search, adr/0007.md); nested folders work, several \
                       prefixes union; unclear kind of knowledge — search the whole project and \
                       widen after weak results. wt searches a git worktree of the project \
                       instead of the main checkout (default: the worktree of the session's \
                       cwd; wt=\".\" — the main checkout). Zero results do not prove absence: \
                       check subject, project, scope."
    )]
    async fn bars_search(
        &self,
        original: observation::Original,
        Parameters(args): Parameters<SearchArgs>,
    ) -> CallToolResult {
        self.search_impl(args, original.0).await
    }
}

#[tool_router(router = graph_search_tool_router)]
impl BarsMcp {
    #[tool(
        name = "bars_search",
        annotations(read_only_hint = true),
        description = "Search project documentation with this instead of Grep or Glob. \
                       Graph-enabled form: mode=mix adds related sources from the graph, \
                       mode=graph returns relations instead of fragments; without mode — the \
                       same three queries as the base search (question, like, occurrences). \
                       Scope with in: path prefixes (features, features/search); empty — whole \
                       project. wt selects a git worktree (wt=\".\" — the main checkout). Zero \
                       results do not prove absence: check subject, project, scope."
    )]
    async fn bars_search_graph(
        &self,
        original: observation::Original,
        Parameters(args): Parameters<GraphSearchArgs>,
    ) -> CallToolResult {
        self.graph_search_impl(args, original.0).await
    }
}
