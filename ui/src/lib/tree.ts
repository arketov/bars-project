// Дерево «модуль → папки → файлы» с галочками (Т-14, main-window.md).
// Пути узлов считаются от корня документации; корневой модуль называется `.`, его файлы — `./имя`.

import { humanName, moduleLabel } from "./format";
import type { TreeDocument } from "./types";

export interface TreeNode {
  /** Путь от корня документации; у корневого модуля — `.`. */
  path: string;
  /** Имя как на диске. */
  name: string;
  /** Имя для людей; у модуля — «(корень)» для `.`. */
  label: string;
  kind: "module" | "dir" | "file";
  chunks: number;
  children: TreeNode[];
  /** Исходный путь индекса от корня проекта; только у файла. */
  documentPath?: string;
  /** Заголовок документа из индекса; только у файла. */
  title?: string;
  /** Исходный путь `Index.md` папки или модуля (Т-32); клик по имени папки открывает его. */
  indexPath?: string;
  /** Документ есть на диске, но ещё не в индексе (Т-33): число чанков неизвестно. */
  indexed?: false;
  /** Папка вложенного проекта или его области (Т-7): без галочки, с пометкой и действием «Открыть проект». */
  /** `kind: "worktree"` — папка git worktree внутри проекта: серая пометка «worktree», без «Открыть проект». */
  nested?: { name: string; path: string; kind?: "worktree" };
}

/** Вложенный зарегистрированный проект, область которого исключена из индекса внешнего. */
export interface NestedProject {
  name: string;
  /** Корень вложенного проекта. */
  path: string;
  /** Его папка от корня внешнего проекта. */
  dir: string;
  /** Его исключённая область от корня внешнего проекта. */
  area: string;
  /** Папка worktree, а не вложенный проект; `name` — имя worktree, `path` — его корень. */
  kind?: "worktree";
}

/** Дерево с диска (`tree_read`): пути от корня проекта; пустые папки видны, документы без индекса тоже. */
export interface DiskTree {
  files: string[];
  dirs: string[];
  nested?: NestedProject[];
}

export type CheckState = "all" | "some" | "none";

export interface SearchScope {
  modules: string[];
  /** Файлы от корня документации. */
  files: string[];
}

/** Путь документа относительно корня документации. */
export function relativeToDocs(path: string, docsRoot: string): string {
  const root = docsRoot.replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "");
  const clean = path.replace(/\\/g, "/");
  return root && clean.startsWith(root + "/") ? clean.slice(root.length + 1) : clean;
}

function joinPath(base: string, name: string): string {
  return base && name ? `${base}/${name}` : base || name;
}

/** Корень документации как префикс путей проекта: `docs`, `a/b` или пусто для `.`. */
export function docsPrefix(docsRoot: string): string {
  return docsRoot.replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "");
}

/** Путь узла дерева (от корня документации; корневая группа — `.`, файлы корня — `./имя`) → путь проекта. */
export function projectPathOf(nodePath: string, docsRoot: string): string {
  const relative = nodePath === "." ? "" : nodePath.replace(/^\.\//, "");
  return joinPath(docsPrefix(docsRoot), relative) || ".";
}

/**
 * Дерево «модуль → папки → файлы». Без `disk` — по индексу; с `disk` — по диску (Т-33): документы
 * индекса, которых на диске уже нет, не показываются, а документы и пустые папки с диска добавляются.
 */
export function buildTree(documents: TreeDocument[], docsRoot: string, disk?: DiskTree): TreeNode[] {
  const unindexed = new Set<string>();
  if (disk) {
    const onDisk = new Set(disk.files);
    const known = new Set(documents.map((document) => document.path));
    documents = documents.filter((document) => onDisk.has(document.path));
    for (const path of disk.files) {
      if (known.has(path)) continue;
      unindexed.add(path);
      documents.push({ path, module: "", title: path.slice(path.lastIndexOf("/") + 1), chunks: 0 });
    }
  }
  const modules = new Map<string, TreeNode>();
  const ensureModule = (name: string): TreeNode => {
    let node = modules.get(name);
    if (!node) {
      node = { path: name, name, label: moduleLabel(name), kind: "module", chunks: 0, children: [] };
      modules.set(name, node);
    }
    return node;
  };
  for (const document of documents) {
    const relative = relativeToDocs(document.path, docsRoot);
    const parts = relative.split("/");
    const module = parts.length > 1 ? parts[0] : ".";
    let node = ensureModule(module);
    node.chunks += document.chunks;
    const rest = module === "." ? parts : parts.slice(1);
    // Файлы корня получают путь `./имя`: так корневой модуль `.` не путается с модулем-папкой.
    let path = module;
    rest.forEach((part, index) => {
      path = `${path}/${part}`;
      const isFile = index === rest.length - 1;
      let child = node.children.find((candidate) => candidate.path === path);
      if (!child) {
        child = {
          path,
          name: part,
          label: humanName(part),
          kind: isFile ? "file" : "dir",
          chunks: 0,
          children: [],
          ...(isFile ? { documentPath: document.path, title: document.title } : {}),
          ...(isFile && unindexed.has(document.path) ? { indexed: false as const } : {}),
        };
        node.children.push(child);
      }
      child.chunks += document.chunks;
      node = child;
    });
  }
  for (const dir of disk?.dirs ?? []) {
    const parts = relativeToDocs(dir, docsRoot).split("/").filter(Boolean);
    if (!parts.length) continue;
    let node = ensureModule(parts[0]);
    let path = parts[0];
    for (const part of parts.slice(1)) {
      path = `${path}/${part}`;
      let child = node.children.find((candidate) => candidate.path === path);
      if (!child) {
        child = { path, name: part, label: humanName(part), kind: "dir", chunks: 0, children: [] };
        node.children.push(child);
      }
      node = child;
    }
  }
  // Вложенные проекты (Т-7): папка проекта и папка его области — пометка вместо галочки.
  if (disk?.nested?.length) {
    const marks = new Map<string, { name: string; path: string; kind?: "worktree" }>();
    for (const item of disk.nested) {
      const mark = { name: item.name, path: item.path, ...(item.kind ? { kind: item.kind } : {}) };
      marks.set(item.dir, mark);
      marks.set(item.area, mark);
    }
    const mark = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        const found = node.kind === "file" ? undefined : marks.get(projectPathOf(node.path, docsRoot));
        if (found) node.nested = found;
        mark(node.children);
      }
    };
    mark([...modules.values()]);
  }
  const sortNodes = (nodes: TreeNode[]) => {
    // Папки раньше файлов, внутри — по имени; `Index.md` первым среди файлов.
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      const index = (n: TreeNode) => (n.name.toLowerCase() === "index.md" ? 0 : 1);
      return index(a) - index(b) || a.name.localeCompare(b.name, "ru");
    });
    nodes.forEach((node) => sortNodes(node.children));
  };
  const attachIndex = (node: TreeNode) => {
    const index = node.children.find((child) => child.kind === "file" && child.name.toLowerCase() === "index.md");
    if (index?.documentPath) node.indexPath = index.documentPath;
    // Папка без файла: клик по имени открывает пустой документ, файл появится при первой правке (Т-32).
    else if (disk && node.path !== ".") node.indexPath = projectPathOf(`${node.path}/index.md`, docsRoot);
    node.children.forEach(attachIndex);
  };
  modules.forEach(attachIndex);
  const result = [...modules.values()];
  result.forEach((module) => sortNodes(module.children));
  // Корневой модуль первым, остальные по имени.
  result.sort((a, b) => (a.path === "." ? -1 : b.path === "." ? 1 : a.path.localeCompare(b.path, "ru")));
  return result;
}

/** Покрывает ли отмеченный путь `selected` путь `target`. */
export function covers(selected: string, target: string): boolean {
  return selected === target || target.startsWith(selected + "/");
}

export function leaves(node: TreeNode): string[] {
  return node.kind === "file" ? [node.path] : node.children.flatMap(leaves);
}

const isCovered = (sel: ReadonlySet<string>, path: string) => [...sel].some((s) => covers(s, path));

export function checkState(node: TreeNode, sel: ReadonlySet<string>): CheckState {
  if (isCovered(sel, node.path)) return "all";
  return leaves(node).some((leaf) => isCovered(sel, leaf)) ? "some" : "none";
}

/** Ставит или снимает галочку; снятие внутри отмеченного предка отмечает соседей (main-window.md). */
export function toggle(
  tree: TreeNode[],
  sel: ReadonlySet<string>,
  target: string,
  checked: boolean,
): Set<string> {
  const next = new Set(sel);
  if (checked) {
    for (const s of [...next]) if (s !== target && covers(target, s)) next.delete(s);
    next.add(target);
    return next;
  }
  const ancestor = [...next].find((s) => covers(s, target));
  for (const s of [...next]) if (covers(target, s)) next.delete(s);
  if (ancestor && ancestor !== target) {
    next.delete(ancestor);
    const start = findNode(tree, ancestor);
    if (start) expandAround(start, target, next);
  }
  return next;
}

function expandAround(node: TreeNode, target: string, into: Set<string>): void {
  for (const child of node.children) {
    if (child.path === target) continue;
    if (child.path !== target && covers(child.path, target)) expandAround(child, target, into);
    else into.add(child.path);
  }
}

export function findNode(tree: TreeNode[], path: string): TreeNode | undefined {
  for (const node of tree) {
    if (node.path === path) return node;
    const inner = findNode(node.children, path);
    if (inner) return inner;
  }
  return undefined;
}

/** Узел-файл дерева по исходному пути документа (`docs/a.md`); у документа вне дерева узла нет. */
export function findDocumentNode(tree: TreeNode[], documentPath: string): TreeNode | undefined {
  for (const node of tree) {
    if (node.documentPath === documentPath) return node;
    const inner = findDocumentNode(node.children, documentPath);
    if (inner) return inner;
  }
  return undefined;
}

/** Модули, затронутые выбором, для строки «Искать в: …» и подписи «Отмечено модулей: N из M». */
export function touchedModules(tree: TreeNode[], sel: ReadonlySet<string>): TreeNode[] {
  return tree.filter((module) => checkState(module, sel) !== "none");
}

/** Параметры поиска: целиком отмеченные модули — в `modules`, остальное — файлами. */
export function searchScope(tree: TreeNode[], sel: ReadonlySet<string>): SearchScope {
  const scope: SearchScope = { modules: [], files: [] };
  for (const module of tree) {
    const state = checkState(module, sel);
    if (state === "all") scope.modules.push(module.path);
    else if (state === "some") {
      const picked = leaves(module).filter((leaf) => isCovered(sel, leaf));
      scope.files.push(...picked.map((leaf) => leaf.replace(/^\.\//, "")));
    }
  }
  return scope;
}

/** Фильтр по показанному имени, пути и названию документа; совпавшая папка показывается целиком. */
export function filterTree(tree: TreeNode[], text: string): TreeNode[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return tree;
  const matches = (node: TreeNode) =>
    node.label.toLowerCase().includes(needle) || node.path.toLowerCase().includes(needle) || (node.title ?? "").toLowerCase().includes(needle);
  const walk = (node: TreeNode): TreeNode | null => {
    if (node.kind === "file") return matches(node) ? node : null;
    if (matches(node)) return node;
    const children = node.children.map(walk).filter((child): child is TreeNode => child !== null);
    return children.length ? { ...node, children } : null;
  };
  return tree.map(walk).filter((node): node is TreeNode => node !== null);
}
