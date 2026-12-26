import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Sidebar from "./Sidebar.svelte";
import { app } from "./app.svelte";
import { buildTree } from "./tree";
import { inWorktree } from "./contextmenu";
import { documentMenu, linkMenu } from "./menu-model";
import { treeState } from "./tree-state.svelte";
import { splitView, viewKey } from "./view-key";
import type { ProjectInfo, WorktreeStatus } from "./types";

const api = vi.hoisted(() => ({ call: vi.fn(), treeRead: vi.fn(), worktreeObserve: vi.fn() }));
vi.mock("./api", () => ({ ...api, joinPath: vi.fn(), openPath: vi.fn(), pickFolder: vi.fn(), copyText: vi.fn(), documentAction: vi.fn(), documentEditors: vi.fn(), inTauri: () => false }));

const project: ProjectInfo = { name: "bars", path: "C:\\w\\bars", docs_root: "docs", state: "ready", modules: [] };
const docs = [
  { path: "docs/features/a.md", module: "features", title: "A", chunks: 2 },
  { path: "docs/arch/b.md", module: "arch", title: "B", chunks: 1 },
];
const quorum: WorktreeStatus = { name: "quorum", path: "C:\\w\\bars-wt-quorum", branch: "feat/quorum", locked: null, delta: { state: "ready", documents: 2, pending: 0 } };
const avatar: WorktreeStatus = { name: "avatar", path: "C:\\w\\bars-wt-avatar", branch: null, locked: null, delta: { state: "building", documents: 0, done: 12, total: 40, pending: 0 } };

const components: ReturnType<typeof mount>[] = [];
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(); };
const folder = () => document.querySelector<HTMLElement>('[data-testid="worktree-folder"]');
const items = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="worktree-item"]'));

beforeEach(() => {
  api.call.mockImplementation(async (method: string) => {
    if (method === "tree") return { docs_root: "docs", documents: docs };
    if (method === "status") return { worktrees: [quorum, avatar] };
    if (method === "search") return { results: [], applied: { results: 5, candidates: 5, rerank_candidates: 0, min_score: 0, score_kind: "none", clamped: false }, indexing: false, pending: 0 };
    return { accepted: true };
  });
  api.treeRead.mockResolvedValue({ status: "ok", docs_root: "docs", revision: "r", dirs: [], files: docs.map((d) => ({ path: d.path, size: 1, modified: 1 })), problems: [] });
  api.worktreeObserve.mockResolvedValue(undefined);
  app.projects = [project]; app.current = project.path; app.activity = null; app.filter = "";
  app.tree = buildTree(docs, "docs");
  app.worktrees = [quorum, avatar];
  components.push(mount(Sidebar, { target: document.body })); flushSync();
});
afterEach(async () => {
  for (const component of components.splice(0)) await unmount(component);
  treeState.expanded.clear(); app.closeWorktree("quorum"); app.closeWorktree("avatar");
  document.body.innerHTML = ""; app.clearSelection(); app.current = null; app.projects = []; app.worktrees = []; app.wtTrees = {}; app.wtErrors = {};
  vi.clearAllMocks();
});

it("worktree_folder_in_tree_and_isolated_selection: папка «worktree», вид без смешивания выбора", async () => {
  // Папка «worktree» после модулей: число worktree справа, свёрнута.
  expect(folder()).not.toBeNull();
  expect(folder()!.querySelector(".head .ct")!.textContent).toBe("2");
  expect(items()).toHaveLength(0);
  folder()!.querySelector<HTMLButtonElement>(".head .caret")!.click(); flushSync();

  // По папке на worktree: имя, ветка (или detached) и состояние дельты.
  expect(items().map((item) => item.querySelector(".nm")!.textContent)).toEqual(["quorum", "avatar"]);
  expect(items().map((item) => item.querySelector(".tag")!.textContent)).toEqual(["feat/quorum", "detached"]);
  expect(items().map((item) => item.querySelector(".st")!.textContent)).toEqual(["готов, 2 отличаются", "строится 12 из 40"]);
  expect(items().every((item) => item.querySelector("input[type=checkbox]") === null)).toBe(true);

  // Раскрытие worktree — первое обращение: дерево по диску W и индексу вида, граф и аудиты неактивны.
  items()[0].querySelector<HTMLButtonElement>(".caret")!.click(); await settle();
  expect(api.call).toHaveBeenCalledWith("tree", expect.objectContaining({ project: project.path, wt: "quorum" }));
  expect(api.treeRead).toHaveBeenCalledWith(viewKey(project.path, "quorum"));
  expect(app.focusWt).toBe("quorum");
  const disabled = Array.from(items()[0].querySelectorAll<HTMLButtonElement>('[data-testid="worktree-disabled"]'));
  expect(disabled.map((button) => button.disabled)).toEqual([true, true, true]);
  expect(disabled.every((button) => button.title === "только у основного checkout")).toBe(true);
  const inside = () => Array.from(items()[0].querySelectorAll<HTMLInputElement>('.node.module input[type=checkbox]'));
  expect(inside()).toHaveLength(2);

  // Галочка в worktree: выбор принадлежит виду, основной checkout остаётся пустым.
  inside()[0].click(); await settle();
  expect(app.selectionView).toBe("quorum");
  expect(app.selected.size).toBe(1);
  expect(app.scope.modules).toHaveLength(1);
  // Галочки модулей основного checkout: те, что лежат внутри папок worktree, сюда не входят.
  const mainBoxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('.tree > .node input[type=checkbox]')).filter((box) => !items().some((item) => item.contains(box)));
  expect(mainBoxes().every((box) => !box.checked)).toBe(true);
  expect(document.querySelector('[data-testid="selection-hint"]')!.textContent).toBe("Поиск идёт по одному виду");

  // Поиск идёт по виду, в котором стоят галочки.
  app.query = "кворум";
  await app.search();
  expect(api.call).toHaveBeenCalledWith("search", expect.objectContaining({ wt: "quorum", project: project.path }));

  // Галочка в основном checkout снимает выбор worktree и говорит об этом.
  app.toggleNode(app.tree[0].path, true);
  flushSync();
  expect(app.selectionView).toBeNull();
  expect(app.selected.size).toBe(1);
  expect(app.selectionHint).toContain("Поиск идёт по одному виду");
  expect(app.selectionHint).toContain("quorum");
  expect(inside().every((box) => !box.checked)).toBe(true);
  await app.search();
  const last = api.call.mock.calls.filter(([method]) => method === "search").at(-1)![1];
  expect(last).not.toHaveProperty("wt");
});

it("смена проекта: пока дерево не получено — заглушка, «пусто» только после ответа, при ошибке — причина", async () => {
  const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  let answer!: (value: unknown) => void;
  const pending = new Promise((resolve) => { answer = resolve; });
  api.call.mockImplementation(async (method: string) => {
    if (method === "tree") return pending;
    if (method === "status") return null;
    throw new Error("не нужно");
  });
  api.treeRead.mockResolvedValue({ status: "ok", docs_root: "docs", revision: "e", dirs: [], files: [], problems: [] });
  const other = { ...project, name: "other", path: "C:\\w\\other" };
  const third = { ...project, name: "third", path: "C:\\w\\third" };
  app.projects = [project, other, third];
  const tree = () => document.querySelector(".tree")!;

  const switching = app.select(other.path); flushSync();
  expect(tree().querySelector(".skeleton")).not.toBeNull();
  expect(tree().textContent).not.toContain("пока нет документов");
  expect(tree().textContent).not.toContain("Ничего не найдено");

  answer({ docs_root: "docs", documents: [] });
  await switching; await settle();
  expect(tree().querySelector(".skeleton")).toBeNull();
  expect(tree().textContent).toContain("пока нет документов");

  api.treeRead.mockRejectedValue(new Error("Нет доступа"));
  await app.select(third.path); await settle();
  expect(tree().querySelector(".skeleton")).toBeNull();
  expect(tree().textContent).toContain("Нет доступа");
  expect(tree().textContent).not.toContain("пока нет документов");
  app.stop();
  visible.mockRestore();
});

it("worktree: заглушка до ответа, «пусто» после пустого ответа, при ошибке — причина", async () => {
  folder()!.querySelector<HTMLButtonElement>(".head .caret")!.click(); flushSync();
  let answer!: (value: unknown) => void;
  api.treeRead.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  api.call.mockImplementation(async (method: string) => method === "tree" ? { docs_root: "docs", documents: [] } : method === "status" ? { worktrees: [quorum, avatar] } : { accepted: true });
  items()[0].querySelector<HTMLButtonElement>(".caret")!.click(); await settle();
  expect(items()[0].querySelector(".skeleton")).not.toBeNull();
  expect(items()[0].textContent).not.toContain("пока ничего нет");

  answer({ status: "ok", docs_root: "docs", revision: "e", dirs: [], files: [], problems: [] });
  await settle();
  expect(items()[0].querySelector(".skeleton")).toBeNull();
  expect(items()[0].textContent).toContain("пока ничего нет");

  api.treeRead.mockRejectedValueOnce(new Error("Корень документации недоступен"));
  items()[1].querySelector<HTMLButtonElement>(".caret")!.click(); await settle();
  expect(items()[1].querySelector(".skeleton")).toBeNull();
  expect(items()[1].textContent).toContain("Корень документации недоступен");
});

it("ключ вида разбирается на проект и worktree; основной checkout ключом не меняется", () => {
  expect(viewKey("C:\\w\\bars", null)).toBe("C:\\w\\bars");
  expect(splitView("C:\\w\\bars")).toEqual({ project: "C:\\w\\bars", wt: null });
  expect(splitView(viewKey("C:\\w\\bars", "quorum"))).toEqual({ project: "C:\\w\\bars", wt: "quorum" });
});

it("worktree, которого больше нет, снимает выбор в нём", () => {
  app.toggleNode("features", true, "quorum");
  expect(app.selectionView).toBe("quorum");
  (app as unknown as { applyWorktrees(list: WorktreeStatus[]): void }).applyWorktrees([avatar]);
  expect(app.selectionView).toBeNull();
  expect(app.selected.size).toBe(0);
});

it("снятая последняя галочка в worktree возвращает поиск ко всему проекту", async () => {
  app.wtTrees = { quorum: app.tree };
  app.toggleNode("features", true, "quorum");
  app.toggleNode("features", false, "quorum");
  expect([app.selected.size, app.selectionView, app.selectionHint]).toEqual([0, null, null]);
  app.query = "кворум";
  await app.search();
  expect(api.call.mock.calls.filter(([method]) => method === "search").at(-1)![1]).not.toHaveProperty("wt");
});

it("документ, которого нет в основном checkout, рисуется в дереве worktree без ошибки", async () => {
  const own = [...docs, { path: "docs/features/new.md", module: "features", title: "Новый", chunks: 1 }];
  api.call.mockImplementation(async (method: string) => method === "tree" ? { docs_root: "docs", documents: own } : method === "status" ? { worktrees: [quorum, avatar] } : { accepted: true });
  api.treeRead.mockResolvedValue({ status: "ok", docs_root: "docs", revision: "w", dirs: [], files: own.map((d) => ({ path: d.path, size: 1, modified: 1 })), problems: [] });
  folder()!.querySelector<HTMLButtonElement>(".head .caret")!.click(); flushSync();
  items()[0].querySelector<HTMLButtonElement>(".caret")!.click(); await settle();
  items()[0].querySelector<HTMLButtonElement>('.row[data-folder-path="features"] .caret')!.click(); flushSync();
  expect(items()[0].querySelector('.row[data-document-path="docs/features/new.md"]')).not.toBeNull();
});

it("вид worktree узнаётся по разметке, а меню в нём не несёт команд файла", () => {
  const view = document.createElement("div");
  view.innerHTML = '<div data-wt="quorum"><i id="row"></i></div><div data-worktree="quorum"><i id="tab"></i></div>'
    + '<section class="document"><header><span data-testid="worktree-tag"></span></header><a id="doc"></a></section>'
    + '<article class="doc"><span data-testid="worktree-plate"></span><a id="card"></a></article>'
    + '<section class="document"><header></header><a id="main"></a></section>';
  for (const id of ["row", "tab", "doc", "card"]) expect(inWorktree(view.querySelector(`#${id}`))).toBe(true);
  expect(inWorktree(view.querySelector("#main"))).toBe(false);

  const target = { path: "docs/features/a.md", state: "ready", inTree: true, worktree: true, tab: { others: 1, right: 0, canMove: true } };
  const tabIds = ["tab.close", "tab.closeOthers", "tab.closeRight", "tab.move"];
  expect(documentMenu({ ...target, place: "card" })).toEqual([]);
  for (const place of ["tab", "header", "render"] as const) expect(documentMenu({ ...target, place }).map((item) => item.id)).toEqual(tabIds);
  expect(documentMenu({ ...target, place: "editor" }).map((item) => item.id))
    .toEqual(["text.undo", "text.redo", "text.cut", "text.copy", "text.paste", "text.selectAll", ...tabIds]);
  for (const resolved of [true, false]) expect(linkMenu({ resolved, canCreate: true, worktree: true }).map((item) => item.id)).toEqual(["link.copy"]);
});
