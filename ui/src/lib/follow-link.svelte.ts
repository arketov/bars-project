import { app } from "./app.svelte";
import { call, entryCreateDoc } from "./api";
import { documentTargets, resolveWikilink, wikiTarget } from "./link-picker";
import { resolveDocumentLink } from "./markdown";
import { docsPrefix, projectPathOf } from "./tree";
import { BarsError, type ReadOutput } from "./types";
import { viewKey } from "./view-key";

/** Только путь внутри docs; имена проверит общий обработчик создания файла. */
export function missingLinkPath(source: string, docsRoot: string, raw: string, wiki: boolean): string | null {
  const name = wiki ? wikiTarget(raw)?.replace(/\\/g, "/") : null;
  const path = wiki && name ? name.includes("/") ? projectPathOf(`${name}.md`, docsRoot) : [...source.split("/").slice(0,-1), `${name}.md`].join("/")
    : !wiki ? resolveDocumentLink(source, raw) : null;
  if (!path) return null;
  const root = docsPrefix(docsRoot);
  if (root && !path.startsWith(root + "/")) return null;
  if (path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === "..") || /[:*?"<>|\x00-\x1f]/.test(path)) return null;
  return path;
}

/** Первый из путей, по которому в копии worktree есть файл. */
async function inWorktree(project: string, wt: string, paths: (string | null)[]): Promise<string | null> {
  for (const path of new Set(paths)) {
    if (!path) continue;
    try {
      await call<ReadOutput>("read", { cwd: project, project, wt, path: `./${path}` });
      return path;
    } catch (error) {
      if (!(error instanceof BarsError && error.kind === "file_not_found")) throw error;
    }
  }
  return null;
}

class FollowLink {
  pending = $state<{project: string; path: string; wt?: string} | null>(null);
  error = $state(""); busy = $state(false);
  /** `wt` — имя worktree документа со ссылкой: цель ищется, открывается и создаётся в той же копии. */
  async open(project: string, source: string, raw: string, wiki: boolean, wt: string | null = null): Promise<void> {
    const tree = wt ? app.wtTrees[wt] : app.tree;
    // Дерево worktree ещё не читали: основное только подсказывает, где искать, а есть ли файл, решает чтение копии.
    const targets = documentTargets(tree ?? app.tree, app.docsRoot, true);
    const target = wiki ? resolveWikilink(targets, source, raw)?.path : resolveDocumentLink(source, raw);
    const path = missingLinkPath(source, app.docsRoot, raw, wiki);
    let found = target && targets.some(t => t.path === target) ? target : null;
    if (wt && !tree) {
      try { found = await inWorktree(project, wt, [path, found]); }
      catch (error) { app.flash(error instanceof Error ? error.message : String(error), true); return; }
      if (app.current && app.current !== project) return;
    }
    const view = wt ? { wt } : {};
    if (found) {
      await app.openDocument({path: found, title: found.split("/").pop() ?? found, first_line:0,last_line:0, ...view}); return;
    }
    if (!path) { app.flash("Недопустимый путь ссылки", true); return; }
    this.pending = {project,path,...view}; this.error = "";
  }
  async create(): Promise<void> {
    const request = this.pending; if (!request || this.busy) return;
    if (app.current && app.current !== request.project) { this.error = "Проект изменился. Откройте ссылку заново."; return; }
    this.busy = true; this.error = "";
    try {
      const slash = request.path.lastIndexOf("/");
      const result = await entryCreateDoc(viewKey(request.project, request.wt), slash < 0 ? "." : request.path.slice(0,slash), request.path.slice(slash+1));
      if (result.status !== "ok") { this.error = result.message ?? "Не удалось создать документ"; return; }
      this.pending = null;
      if (app.current && app.current !== request.project) return;
      if (request.wt) await app.loadWorktreeTree(request.wt); else await app.loadTree();
      await app.openDocument({path:result.path,title:result.path.split("/").pop() ?? result.path,first_line:0,last_line:0, focusEditor: true, ...(request.wt ? { wt: request.wt } : {})});
    } catch (error) { this.error = String(error); }
    finally { this.busy = false; }
  }
}
export const followLink = new FollowLink();
