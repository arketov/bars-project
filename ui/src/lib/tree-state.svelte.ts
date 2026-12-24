// Что дерево помнит вне своих строк: раскрытые папки, открытый документ и строка в порядке Tab
// (docs/features/knowledge-base/tree-and-files.md, «Дерево в окне»).
import { SvelteSet } from "svelte/reactivity";
import { movedPath } from "./moved.svelte";

const key = (wt: string | null | undefined, path: string) => `${wt ?? ""}\u0000${path}`;

class TreeState {
  /** Раскрытые папки: фильтр размонтирует строки, а раскрытие должно пережить его. Сбрасывается при смене проекта. */
  expanded = new SvelteSet<string>();
  /** Вкладка документа, которую дерево подсвечивает; `wt` — имя worktree, `path` — путь от корня проекта. */
  shown = $state<{ id: string; wt: string | null; path: string } | null>(null);

  isExpanded(wt: string | null, path: string): boolean {
    return this.expanded.has(key(wt, path));
  }

  setExpanded(wt: string | null, path: string, open: boolean): void {
    if (open) this.expanded.add(key(wt, path));
    else this.expanded.delete(key(wt, path));
  }

  /** Раскрывает папки над узлом основного дерева. */
  reveal(path: string): void {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) this.setExpanded(null, parts.slice(0, depth).join("/"), true);
  }

  /** Переименованная или перенесённая папка остаётся раскрытой. */
  moved(from: string, to: string): void {
    const prefix = key(null, "");
    for (const item of [...this.expanded]) {
      if (!item.startsWith(prefix)) continue;
      const path = item.slice(prefix.length);
      const next = movedPath(path, from, to);
      if (next !== path) { this.expanded.delete(item); this.expanded.add(key(null, next)); }
    }
  }
}

export const treeState = new TreeState();

/** Строки основного дерева (без worktree) в порядке на экране. */
export function mainRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".row[data-tree-node]:not([data-wt])")];
}

/** Ровно одна строка дерева стоит в порядке Tab; остальные обходятся стрелками. */
export function rovingRows(tree: HTMLElement) {
  let current = "";
  const rowKey = (row: HTMLElement) => key(row.dataset.wt, row.dataset.treeNode ?? "");
  const apply = () => {
    const rows = [...tree.querySelectorAll<HTMLElement>(".row[data-tree-node]")];
    const active = rows.find((row) => rowKey(row) === current) ?? rows[0];
    for (const row of rows) {
      const index = row === active ? 0 : -1;
      row.tabIndex = index;
      const project = row.querySelector<HTMLElement>(".nested-open");
      if (project) project.tabIndex = index;
    }
  };
  const focused = (event: Event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".row[data-tree-node]");
    if (row) { current = rowKey(row); apply(); }
  };
  const observer = new MutationObserver(apply);
  observer.observe(tree, { childList: true, subtree: true });
  tree.addEventListener("focusin", focused);
  apply();
  return { destroy() { observer.disconnect(); tree.removeEventListener("focusin", focused); } };
}
