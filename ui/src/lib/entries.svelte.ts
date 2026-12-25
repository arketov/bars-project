// Операции с файлами и папками дерева (Т-33): запрос из меню → диалог → команда → перечитанное дерево.
// Устройство — docs/features/knowledge-base/tree-and-files.md.

import { tick } from "svelte";
import { app } from "./app.svelte";
import { entryCreateDir, entryCreateDoc, entryMove, entryPlanDelete, entryPlanMove, entryTrash, type DeletePlan, type EntryResult, type MovePreview } from "./api";
import { findNode, projectPathOf, relativeToDocs, type TreeNode } from "./tree";
import { mainRows, treeState } from "./tree-state.svelte";
import { moved } from "./moved.svelte";

export type EntryAction = "newDoc" | "newDir" | "rename" | "move" | "trash";

export interface EntryRequest {
  action: EntryAction;
  project: string;
  docsRoot: string;
  /** Узел дерева: в нём создаётся новое, его переименовывают, переносят или удаляют. */
  node: TreeNode;
  /** Текущее имя на диске; у корня документации пусто. */
  name: string;
  /** Сколько документов внутри узла (для файла — 1). */
  docs: number;
}

/** Папки, куда можно перенести узел: корень документации и все папки дерева, кроме самого узла и его потомков. */
export interface Destination {
  /** Путь узла дерева; корень документации — `.`. */
  path: string;
  label: string;
  depth: number;
}

export function isDirectory(node: TreeNode): boolean {
  return node.kind !== "file";
}

function countDocs(node: TreeNode): number {
  return node.kind === "file" ? 1 : node.children.reduce((sum, child) => sum + countDocs(child), 0);
}

/** Имя папки или файла на диске из пути узла. */
export function nodeName(node: TreeNode): string {
  return node.path === "." ? "" : node.name;
}

/** Путь узла дерева без последнего звена: `a/b/x.md` → `a/b`; модуль и файл корня → `.`. */
export function parentNodePath(node: TreeNode): string {
  const trimmed = node.path.replace(/^\.\//, "");
  const slash = trimmed.lastIndexOf("/");
  return slash < 0 ? "." : trimmed.slice(0, slash);
}

export function destinations(tree: TreeNode[], moving: TreeNode): Destination[] {
  const here = parentNodePath(moving);
  const named = (path: string, label: string) => (path === here ? `${label} — сейчас здесь` : label);
  const list: Destination[] = [{ path: ".", label: named(".", "Корень документации"), depth: 0 }];
  const walk = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      if (node.kind === "file" || node.path === ".") continue;
      if (isDirectory(moving) && (node.path === moving.path || node.path.startsWith(moving.path + "/"))) continue;
      list.push({ path: node.path, label: named(node.path, node.label), depth });
      walk(node.children, depth + 1);
    }
  };
  walk(tree, 1);
  return list;
}

class Entries {
  request = $state<EntryRequest | null>(null);
  busy = $state(false);
  error = $state<string | null>(null);
  preview = $state<MovePreview | null>(null);
  previewValue = "";
  report = $state<{path: string; reason: string}[] | null>(null);
  /** Подтверждение удаления: `loading` — идёт подсчёт входящих ссылок, `unchecked` — индекс ссылок недоступен. */
  deleteState = $state<"loading" | "ready" | "unchecked">("loading");
  deletePlan = $state<DeletePlan | null>(null);
  /** Номер подсчёта: ответ закрытого или переоткрытого диалога его не перезаписывает. */
  private planSeq = 0;
  /** Куда вернуть фокус после диалога: элемент, с которого открыли, и строка дерева. */
  private opener: HTMLElement | null = null;
  private returnPath: string | null = null;

  /** Открывает диалог для узла дерева; `nodePath` — путь узла (`.` — корень документации). */
  open(action: EntryAction, nodePath: string): void {
    const project = app.current;
    if (!project || this.busy) return;
    const node: TreeNode | undefined = nodePath === "."
      ? app.tree.find((module) => module.path === ".") ?? { path: ".", name: "", label: "Корень документации", kind: "module", chunks: 0, children: [] }
      : findNode(app.tree, nodePath);
    if (!node) return;
    if (node.path === "." && action !== "newDoc" && action !== "newDir") return;
    this.error = null;
    this.preview = null; this.report = null;
    this.deletePlan = null; this.deleteState = "loading";
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.returnPath = node.path;
    const request: EntryRequest = { action, project, docsRoot: app.docsRoot, node, name: nodeName(node), docs: countDocs(node) };
    this.request = request;
    if (action === "trash") void this.planDelete(request, ++this.planSeq);
  }

  /** Число входящих ссылок считается один раз, при открытии диалога (tree-and-files.md, «Удаление»). */
  private async planDelete(request: EntryRequest, seq: number): Promise<void> {
    let plan: DeletePlan | null = null;
    try {
      const answer = await entryPlanDelete(request.project, projectPathOf(request.node.path, request.docsRoot));
      if (answer.status === "ok") plan = answer;
    } catch {
      // Подсчёт не удался: диалог скажет «Ссылки не проверены», удаление остаётся возможным.
    }
    if (this.planSeq !== seq) return;
    this.deletePlan = plan;
    this.deleteState = plan?.links_checked ? "ready" : "unchecked";
  }

  /** Из дерева и пропавшего пункта меню фокус идёт на строку, из вкладки или карточки — обратно на элемент. */
  private returnFocus(): void {
    const opener = this.opener, path = this.returnPath;
    this.opener = null;
    void tick().then(() => {
      if (this.request) return;
      const kept = opener?.isConnected && opener !== document.body ? opener : null;
      const row = mainRows().find((item) => item.dataset.treeNode === path);
      (kept && !kept.closest(".tree, [role=menu]") ? kept : row ?? kept)?.focus();
    });
  }

  cancel(): void {
    if (this.busy) return;
    if (this.request) this.returnFocus();
    this.request = null;
    this.error = null;
    this.preview = null; this.report = null;
    this.deletePlan = null;
    this.planSeq++;
  }

  /** Выполняет запрос; `value` — введённое имя (создание, переименование) или путь папки назначения (перемещение). */
  async submit(value: string): Promise<void> {
    const request = this.request;
    if (!request || this.busy) return;
    if (this.report) { this.cancel(); return; }
    if (request.action === "trash" && this.deleteState === "loading") return;
    const { project, node } = request;
    if (app.current !== project || app.docsRoot !== request.docsRoot) {
      this.error = "Проект изменился. Закройте диалог и откройте его заново.";
      return;
    }
    const at = (nodePath: string) => projectPathOf(nodePath, request.docsRoot);
    this.busy = true;
    this.error = null;
    try {
      if (request.action === "rename" || request.action === "move" || request.action === "trash") {
        // Диск становится истиной: несохранённые правки уходят на диск до переименования и удаления.
        const { editors } = await import("./editors.svelte");
        const stuck = await editors.flush();
        const blocking = stuck.filter((buffer) => buffer.project === project && (request.action !== "trash" || inside(buffer.path, at(node.path), node.kind === "file")));
        if (blocking.length) {
          this.error = blockedMessage(blocking.map((buffer) => buffer.path));
          return;
        }
      }
      if (app.current !== project || app.docsRoot !== request.docsRoot) {
        this.error = "Проект изменился. Закройте диалог и откройте его заново.";
        return;
      }
      /** Токен плана, по которому идёт перенос: показанного пользователю или только что проверенного. */
      let token = "";
      if (request.action === "rename" || request.action === "move") {
        const parent = at(request.action === "rename" ? parentNodePath(node) : value);
        const name = request.action === "rename" ? value.trim() : request.name;
        if (this.preview && this.previewValue === value) {
          token = this.preview.token;
        } else {
          const preview = await entryPlanMove(project, at(node.path), parent, name);
          if (preview.status === "error") { this.error = preview.message; return; }
          // Переименованию без правок ссылок подтверждать нечего: оно идёт сразу. Перемещение показывает план всегда.
          if (request.action === "move" || preview.documents.length || preview.warnings.length) {
            this.preview = preview; this.previewValue = value;
            return;
          }
          if (app.current !== project || app.docsRoot !== request.docsRoot) {
            this.error = "Проект изменился. Закройте диалог и откройте его заново.";
            return;
          }
          this.preview = null;
          token = preview.token;
        }
      }
      let result: EntryResult;
      if (request.action === "newDoc") result = await entryCreateDoc(project, at(node.path), value.trim());
      else if (request.action === "newDir") result = await entryCreateDir(project, at(node.path), value.trim());
      else if (request.action === "rename") result = await entryMove(project, at(node.path), at(parentNodePath(node)), value.trim(), token);
      else if (request.action === "move") result = await entryMove(project, at(node.path), at(value), request.name, token);
      else result = await entryTrash(project, at(node.path));
      if (result.status === "error") {
        this.preview = null;
        this.error = result.message;
        return;
      }
      if (app.current !== project) {
        this.request = null;
        return;
      }
      if (request.action === "trash") {
        // Соседняя строка берётся, пока удаляемая ещё на экране: сначала из той же папки, затем сама папка,
        // чтобы повторный Delete не предлагал удалить соседнюю папку.
        const rows = mainRows(), from = rows.findIndex((item) => item.dataset.treeNode === node.path);
        const parent = rowParent(node.path);
        const sibling = (item: HTMLElement) => rowParent(item.dataset.treeNode!) === parent;
        const near = rows.slice(from + 1).find(sibling) ?? rows.slice(0, from).reverse().find(sibling)
          // Строка «.» без других файлов корня пропадёт вместе с удалённым.
          ?? (parent === "." ? undefined : rows.find((item) => item.dataset.treeNode === parent))
          ?? rows.slice(from + 1).find((item) => !inside(item.dataset.treeNode!, node.path, node.kind === "file"))
          ?? rows[from - 1];
        this.returnPath = from < 0 ? null : near?.dataset.treeNode ?? null;
      } else if ((request.action === "rename" || request.action === "move") && result.path) {
        const relative = relativeToDocs(result.path, request.docsRoot);
        this.returnPath = node.kind === "file" && !relative.includes("/") ? `./${relative}` : relative;
        treeState.moved(node.path, this.returnPath);
        treeState.reveal(this.returnPath);
      }
      this.report = result.failed?.length ? result.failed : null;
      if (!this.report) this.request = null;
      if (request.action === "trash") moved.trashed(project, at(node.path));
      if ((request.action === "rename" || request.action === "move") && result.path) {
        await moved.accept({project, from: at(node.path), to: result.path});
      }
      await app.loadTree();
      app.selected = new Set([...app.selected].filter((path) => !!findNode(app.tree, path)));
      if (request.action === "newDoc" && result.status === "ok") {
        app.flash(`Документ создан: ${result.path}`);
        await app.openDocument({ path: result.path, title: result.path, first_line: 0, last_line: 0, focusEditor: true });
      } else if (request.action === "newDir" && result.status === "ok") {
        app.flash("Папка создана вместе с index.md");
        await app.openDocument({ path: result.index_path ?? "", title: result.path, first_line: 0, last_line: 0, focusEditor: true });
      } else if (result.status === "partial") {
        app.flash(result.failed ? "Перемещено; часть ссылок не обновлена. Список — в диалоге." : `Папка создана, а index.md нет: ${result.message}`, true);
      } else if (request.action === "trash") {
        app.flash("Перемещено в корзину");
      } else {
        app.flash(request.action === "rename" ? "Переименовано" : "Перемещено");
      }
      if (!this.report && request.action !== "newDoc" && request.action !== "newDir") this.returnFocus();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }
}

/** Под какой строкой дерева стоит строка: файлы корня — под «.», модули — на верхнем уровне. */
function rowParent(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** Отказ из-за незаписанных правок называет мешающие документы: они могут быть вне переименовываемого объекта. */
function blockedMessage(paths: string[]): string {
  const named = paths.slice(0, 3).join(", ");
  const rest = paths.length > 3 ? ` и ещё ${paths.length - 3}` : "";
  return `Не записаны несохранённые правки в: ${named}${rest}. Решите конфликт или ошибку записи во вкладке документа.`;
}

/** Лежит ли `path` внутри узла `node` (для файла — это он сам). */
function inside(path: string, node: string, file: boolean): boolean {
  return file ? path === node : path === node || path.startsWith(node + "/");
}

export const entries = new Entries();
