import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "./app.svelte";
import { buildTree, projectPathOf } from "./tree";
import { destinations, entries, parentNodePath } from "./entries.svelte";
import { flushSync, mount, tick, unmount } from "svelte";
import EntryDialog from "./EntryDialog.svelte";
import { BarsError } from "./types";

const api = vi.hoisted(() => ({
  call: vi.fn(),
  treeRead: vi.fn(),
  entryCreateDoc: vi.fn(),
  entryCreateDir: vi.fn(),
  entryMove: vi.fn(),
  entryPlanMove: vi.fn().mockResolvedValue({status: "ok", path: "docs/new.md", token: "snapshot", documents: [], warnings: []}),
  entryTrash: vi.fn(),
  entryPlanDelete: vi.fn().mockResolvedValue({ status: "ok", folder: true, documents: 3, links_checked: true, links: 0, sources: [] }),
  inTauri: () => false,
}));
vi.mock("./api", () => ({ ...api, joinPath: (a: string, b: string) => `${a}/${b}`, openPath: vi.fn(), pickFolder: vi.fn() }));

const project = { path: "C:/Проект", name: "Проект", docs_root: "docs", state: "ready" as const, modules: [] };
const documents = [
  { path: "docs/a/x.md", module: "a", title: "x", chunks: 2 },
  { path: "docs/a/b/y.md", module: "a", title: "y", chunks: 1 },
  { path: "docs/root.md", module: ".", title: "root", chunks: 1 },
];
const disk = {
  files: ["docs/a/x.md", "docs/a/b/y.md", "docs/root.md", "docs/new.md", "docs/a/fresh.md"],
  dirs: ["docs/a", "docs/a/b", "docs/empty", "docs/a/empty-inner"],
};

describe("дерево по диску (Т-33)", () => {
  it("показывает пустые папки и документы без индекса, прячет исчезнувшие с диска", () => {
    const tree = buildTree([...documents, { path: "docs/gone.md", module: ".", title: "gone", chunks: 3 }], "docs", disk);
    const names = (path: string) => tree.find((m) => m.path === path)?.children.map((c) => c.name);
    expect(tree.map((m) => m.path)).toEqual([".", "a", "empty"]);
    expect(names(".")).toEqual(["new.md", "root.md"]);
    expect(names("a")).toEqual(["b", "empty-inner", "fresh.md", "x.md"]);
    const fresh = tree[1].children.find((c) => c.name === "fresh.md")!;
    expect(fresh.indexed).toBe(false);
    expect(fresh.chunks).toBe(0);
    expect(fresh.documentPath).toBe("docs/a/fresh.md");
    expect(tree[1].children.find((c) => c.name === "x.md")!.indexed).toBeUndefined();
  });

  it("без диска строит дерево по индексу, как раньше", () => {
    const tree = buildTree(documents, "docs");
    expect(tree.map((m) => m.path)).toEqual([".", "a"]);
    expect(tree[1].indexPath).toBeUndefined();
  });

  it("папка без index.md получает путь файла папки, папка с ним — его путь (Т-32)", () => {
    const tree = buildTree([...documents, { path: "docs/a/Index.md", module: "a", title: "a", chunks: 1 }], "docs", {
      files: [...disk.files, "docs/a/Index.md"],
      dirs: disk.dirs,
    });
    const a = tree.find((m) => m.path === "a")!;
    expect(a.indexPath).toBe("docs/a/Index.md");
    expect(a.children.find((c) => c.path === "a/b")!.indexPath).toBe("docs/a/b/index.md");
    expect(tree.find((m) => m.path === "empty")!.indexPath).toBe("docs/empty/index.md");
    expect(tree.find((m) => m.path === ".")!.indexPath).toBeUndefined();
  });

  it("корень документации «.»: пути проекта без префикса", () => {
    const tree = buildTree([{ path: "a/x.md", module: "a", title: "x", chunks: 1 }], ".", { files: ["a/x.md"], dirs: ["a", "b"] });
    expect(tree.map((m) => m.path)).toEqual(["a", "b"]);
    expect(tree[1].indexPath).toBe("b/index.md");
    expect(projectPathOf("a/x.md", ".")).toBe("a/x.md");
    expect(projectPathOf(".", ".")).toBe(".");
    expect(projectPathOf("./root.md", "manual/docs")).toBe("manual/docs/root.md");
    expect(projectPathOf(".", "docs")).toBe("docs");
  });
});

describe("обновление дерева", () => {
  beforeEach(() => {
    app.current = project.path;
    app.projects = [project];
    app.tree = [];
    app.treeProblems = [];
  });
  afterEach(() => { app.stop(); vi.restoreAllMocks(); vi.clearAllMocks(); app.current = null; });
  const snapshot = (revision: string, files: string[] = []) => ({ docs_root: "docs", revision, files: files.map(path => ({ path })), dirs: [], problems: [] });

  it("пустое дерево подхватывает новый файл, затем новый заголовок без изменения числа чанков", async () => {
    api.call.mockResolvedValue({ docs_root: "docs", documents: [] });
    api.treeRead.mockResolvedValue(snapshot("empty"));
    await app.loadTree();
    api.call.mockResolvedValue({ docs_root: "docs", documents: [{ path: "docs/n.md", module: ".", title: "Первый", chunks: 1 }] });
    api.treeRead.mockResolvedValue(snapshot("new", ["docs/n.md"]));
    await app.syncTree();
    expect(app.tree[0].children[0].title).toBe("Первый");
    api.call.mockResolvedValue({ docs_root: "docs", documents: [{ path: "docs/n.md", module: ".", title: "Второй", chunks: 1 }] });
    await app.syncTree();
    expect(app.tree[0].children[0].title).toBe("Второй");
  });

  it("поздний снимок не отменяет собственную операцию", async () => {
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    api.call.mockResolvedValue({ docs_root: "docs", documents: [] });
    api.treeRead.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const older = app.syncTree();
    api.treeRead.mockResolvedValue(snapshot("new", ["docs/new.md"]));
    const explicit = app.loadTree();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish(snapshot("old"));
    await Promise.all([older, explicit]);
    expect(app.tree[0].children[0].documentPath).toBe("docs/new.md");
  });

  it("ошибка диска сохраняет последнее дерево и показывает причину", async () => {
    api.call.mockResolvedValue({ docs_root: "docs", documents: [] });
    api.treeRead.mockResolvedValue(snapshot("new", ["docs/new.md"]));
    await app.loadTree();
    api.treeRead.mockRejectedValue(Error("Нет доступа к диску"));
    await app.syncTree();
    expect(app.tree[0].children[0].documentPath).toBe("docs/new.md");
    expect(app.treeProblems[0].reason).toContain("Нет доступа");
  });

  it("смена пустого корня обновляет цель создания даже при прежней ревизии дерева", async () => {
    api.call.mockResolvedValue({ docs_root: "docs", documents: [] });
    api.treeRead.mockResolvedValue(snapshot("empty"));
    await app.loadTree();
    api.treeRead.mockResolvedValue({ ...snapshot("empty"), docs_root: "manual" });
    await app.syncTree();
    expect(app.docsRoot).toBe("manual");
  });

  it("отсутствующий файл папки открывается пустым редактором только по явному клику папки", async () => {
    api.call.mockRejectedValue(new BarsError("Файл не найден", "file_not_found"));
    const hit = { path: "docs/empty/index.md", title: "Пустая", first_line: 0, last_line: 0 };
    await app.openDocument(hit);
    expect(app.viewer?.missing).toBe(true);
    await app.openDocument(hit, true);
    expect(app.viewer).toMatchObject({ missing: false, text: "", hit });
  });
});

describe("операции с файлами и папками", () => {
  beforeEach(() => {
    app.current = project.path;
    app.projects = [project];
    app.docsRoot = "docs";
    app.tree = buildTree(documents, "docs", disk);
    vi.spyOn(app, "loadTree").mockResolvedValue();
    vi.spyOn(app, "openDocument").mockResolvedValue();
    app.selected = new Set(["a/x.md", "gone"]);
  });
  afterEach(() => {
    entries.cancel();
    app.current = null;
    app.tree = [];
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("список папок назначения не содержит переносимую папку и её потомков", () => {
    const moving = app.tree.find((m) => m.path === "a")!;
    expect(destinations(app.tree, moving).map((d) => d.path)).toEqual([".", "empty"]);
    const file = app.tree[1].children.find((c) => c.name === "x.md")!;
    expect(destinations(app.tree, file).map((d) => d.path)).toEqual([".", "a", "a/b", "a/empty-inner", "empty"]);
    expect(parentNodePath(file)).toBe("a");
    expect(parentNodePath(app.tree[0].children[0])).toBe(".");
  });

  it("папки назначения названы как в дереве, нынешняя помечена", () => {
    const file = app.tree[1].children.find((c) => c.name === "x.md")!;
    const labels = destinations(app.tree, file).map((d) => d.label);
    expect(labels).toContain(`${app.tree[1].label} — сейчас здесь`);
    expect(labels).toContain("Empty");
  });

  it("диалог называет путь, не теряет фокус и говорит, что ссылки править не нужно", async () => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    entries.open("rename", "a/x.md");
    const el = document.createElement("div"); document.body.append(el);
    const dialog = mount(EntryDialog, { target: el }); flushSync();
    expect(el.textContent).toContain("Файл: a/x.md");
    expect(el.textContent).toContain("Если изменятся ссылки, bars покажет их перед переименованием.");
    expect(el.querySelector('button[type="submit"]')!.textContent).toBe("Переименовать");
    const input = el.querySelector("input")!;
    input.value = "z.md"; input.dispatchEvent(new Event("input", { bubbles: true })); flushSync();
    api.entryPlanMove.mockResolvedValueOnce({ status: "ok", path: "docs/a/z.md", token: "links", documents: [{ path: "docs/root.md", edits: 1 }], warnings: [] });
    el.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(el.querySelector('button[type="submit"]')));
    expect(el.textContent).toContain("Документов с правками ссылок: 1.");
    expect(el.textContent).not.toContain("Если изменятся ссылки");
    api.entryMove.mockResolvedValueOnce({ status: "error", kind: "exists", message: "уже есть в этой папке" });
    el.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(api.entryMove).toHaveBeenLastCalledWith(project.path, "docs/a/x.md", "docs/a", "z.md", "links");
    // Без правок ссылок переименование идёт сразу, а отказ виден в диалоге у поля.
    input.value = "y.md"; input.dispatchEvent(new Event("input", { bubbles: true })); flushSync();
    api.entryMove.mockResolvedValueOnce({ status: "error", kind: "invalid_move", message: "документы изменились" });
    input.blur();
    el.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(el.querySelector('[role="alert"]')!.textContent).toBe("документы изменились");
    expect(api.entryMove).toHaveBeenLastCalledWith(project.path, "docs/a/x.md", "docs/a", "y.md", "snapshot");
    await unmount(dialog); el.remove();
  });

  it("перемещение без правок ссылок всё равно показывает второй шаг", async () => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    entries.open("move", "a/x.md");
    const el = document.createElement("div"); document.body.append(el);
    const dialog = mount(EntryDialog, { target: el }); flushSync();
    expect(el.textContent).toContain("Перед перемещением bars покажет, какие ссылки изменятся.");
    expect(el.querySelector('button[type="submit"]')!.textContent).toBe("Проверить ссылки");
    const select = el.querySelector("select")!;
    select.value = "a/b"; select.dispatchEvent(new Event("change", { bubbles: true })); flushSync();
    el.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el.textContent).toContain("Ссылки править не нужно."));
    expect(el.querySelector('button[type="submit"]')!.textContent).toBe("Переместить");
    expect(api.entryMove).not.toHaveBeenCalled();
    await unmount(dialog); el.remove();
  });

  it("после отмены фокус возвращается на строку дерева, после удаления — на соседнюю", async () => {
    const host = document.createElement("div"); host.className = "tree";
    host.innerHTML = ["a/x.md", "a/b", "./root.md"].map((path) => `<div class="row" tabindex="-1" data-tree-node="${path}"></div>`).join("");
    document.body.append(host);
    const row = (path: string) => host.querySelector<HTMLElement>(`[data-tree-node="${path}"]`)!;
    row("a/x.md").focus();
    entries.open("rename", "a/x.md");
    (document.activeElement as HTMLElement).blur();
    entries.cancel(); await tick();
    expect(document.activeElement).toBe(row("a/x.md"));
    api.entryTrash.mockResolvedValue({ status: "ok", path: "docs/a/x.md" });
    entries.open("trash", "a/x.md");
    await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
    await entries.submit(""); await tick();
    expect(document.activeElement).toBe(row("a/b"));
    host.remove();
  });

  it("после удаления фокус остаётся в той же папке: на соседе, без соседей — на строке папки", async () => {
    const host = document.createElement("div"); host.className = "tree";
    host.innerHTML = ["a", "a/b", "a/b/y.md", "a/fresh.md", "a/x.md", "empty"].map((path) => `<div class="row" tabindex="-1" data-tree-node="${path}"></div>`).join("");
    document.body.append(host);
    const row = (path: string) => host.querySelector<HTMLElement>(`[data-tree-node="${path}"]`)!;
    api.entryTrash.mockResolvedValue({ status: "ok", path: "docs/a/x.md" });
    const remove = async (path: string) => {
      row(path).focus();
      entries.open("trash", path);
      await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
      await entries.submit(""); await tick();
    };
    // Последний в папке: следующая строка — чужая папка «empty», фокус идёт на предыдущего соседа.
    await remove("a/x.md");
    expect(document.activeElement).toBe(row("a/fresh.md"));
    // Единственный файл папки: фокус на самой папке.
    await remove("a/b/y.md");
    expect(document.activeElement).toBe(row("a/b"));
    host.remove();
  });

  it("диалог удаления согласует местоимение с папкой и файлом", async () => {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    for (const [path, text] of [["a", "её можно восстановить"], ["a/x.md", "его можно восстановить"]]) {
      entries.open("trash", path);
      const el = document.createElement("div"); document.body.append(el);
      const dialog = mount(EntryDialog, { target: el }); flushSync();
      expect(el.textContent).toContain(text);
      entries.cancel();
      await unmount(dialog); el.remove();
    }
  });

  it("новый документ создаётся в папке по пути проекта и открывается", async () => {
    api.entryCreateDoc.mockResolvedValue({ status: "ok", path: "docs/a/n.md" });
    entries.open("newDoc", "a");
    expect(entries.request?.docs).toBe(3);
    await entries.submit("  n  ");
    expect(api.entryCreateDoc).toHaveBeenCalledWith(project.path, "docs/a", "n");
    expect(app.loadTree).toHaveBeenCalled();
    expect(app.openDocument).toHaveBeenCalledWith(expect.objectContaining({ path: "docs/a/n.md", focusEditor: true }));
    expect(entries.request).toBeNull();
  });

  it("новая папка открывает её index.md; частичный успех сообщает причину", async () => {
    api.entryCreateDir.mockResolvedValue({ status: "ok", path: "docs/m", index_path: "docs/m/index.md" });
    entries.open("newDir", ".");
    await entries.submit("m");
    expect(api.entryCreateDir).toHaveBeenCalledWith(project.path, "docs", "m");
    expect(app.openDocument).toHaveBeenCalledWith(expect.objectContaining({ path: "docs/m/index.md", focusEditor: true }));
    api.entryCreateDir.mockResolvedValue({ status: "partial", path: "docs/n", index_path: "docs/n/index.md", kind: "io", message: "диск полон" });
    entries.open("newDir", ".");
    await entries.submit("n");
    expect(app.toast?.text).toContain("диск полон");
    expect(app.toast?.bad).toBe(true);
  });

  it("отказ команды остаётся в диалоге с текстом причины, дерево не перечитывается", async () => {
    api.entryCreateDoc.mockResolvedValue({ status: "error", kind: "exists", message: "«x.md» уже есть в этой папке" });
    entries.open("newDoc", "a");
    await entries.submit("x");
    expect(entries.error).toBe("«x.md» уже есть в этой папке");
    expect(entries.request).not.toBeNull();
    expect(app.loadTree).not.toHaveBeenCalled();
  });

  it("переименование — перенос в ту же папку; перенос сохраняет имя; отметки пропавших узлов снимаются", async () => {
    api.entryMove.mockResolvedValue({ status: "ok", path: "docs/a/z.md" });
    entries.open("rename", "a/x.md");
    await entries.submit("z.md");
    expect(api.entryPlanMove).toHaveBeenCalledTimes(1);
    expect(api.entryMove).toHaveBeenCalledExactlyOnceWith(project.path, "docs/a/x.md", "docs/a", "z.md", "snapshot");
    expect(entries.request).toBeNull();
    entries.open("move", "a/x.md");
    await entries.submit("a/b");
    expect(api.entryMove).toHaveBeenCalledTimes(1);
    await entries.submit("a/b");
    expect(api.entryMove).toHaveBeenLastCalledWith(project.path, "docs/a/x.md", "docs/a/b", "x.md", "snapshot");
    expect([...app.selected]).toEqual(["a/x.md"]);
  });

  it("файл корня: родитель — корень документации", async () => {
    api.entryMove.mockResolvedValue({ status: "ok", path: "docs/r.md" });
    entries.open("rename", "./root.md");
    await entries.submit("r.md");
    expect(api.entryMove).toHaveBeenCalledWith(project.path, "docs/root.md", "docs", "r.md", "snapshot");
  });

  it("удаление идёт в корзину; корень документации открыть для переименования нельзя", async () => {
    api.entryTrash.mockResolvedValue({ status: "ok", path: "docs/a" });
    entries.open("trash", "a");
    expect(entries.request?.docs).toBe(3);
    await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
    expect(api.entryPlanDelete).toHaveBeenCalledWith(project.path, "docs/a");
    await entries.submit("");
    expect(api.entryTrash).toHaveBeenCalledWith(project.path, "docs/a");
    expect(app.toast?.text).toBe("Перемещено в корзину");
    entries.open("rename", ".");
    expect(entries.request).toBeNull();
  });

  it("подтверждение удаления называет число ссылок и документов-источников; без ссылок — пустой список", async () => {
    api.entryPlanDelete.mockResolvedValueOnce({
      status: "ok", folder: false, documents: 1, links_checked: true, links: 3,
      sources: [
        { path: "docs/root.md", title: "root", links: [{ line: 4, text: "x" }, { line: 9, text: "икс" }] },
        { path: "docs/a/b/y.md", links: [{ line: 2, text: "x" }] },
      ],
    });
    entries.open("trash", "a/x.md");
    expect(entries.deleteState).toBe("loading");
    await entries.submit("");
    expect(api.entryTrash).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
    expect(entries.deletePlan?.links).toBe(3);
    expect(entries.deletePlan?.sources).toHaveLength(2);
    entries.cancel();
    expect(entries.deletePlan).toBeNull();
    entries.open("trash", "a/x.md");
    await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
    expect(entries.deletePlan?.sources).toEqual([]);
  });

  it("индекс ссылок недоступен: «Ссылки не проверены», удаление остаётся возможным", async () => {
    api.entryPlanDelete.mockResolvedValueOnce({ status: "ok", folder: false, documents: 1, links_checked: false, links: 0, sources: [] });
    entries.open("trash", "a/x.md");
    await vi.waitFor(() => expect(entries.deleteState).toBe("unchecked"));
    api.entryTrash.mockResolvedValue({ status: "ok", path: "docs/a/x.md" });
    await entries.submit("");
    expect(api.entryTrash).toHaveBeenCalledWith(project.path, "docs/a/x.md");
    api.entryPlanDelete.mockRejectedValueOnce(new Error("воркер ещё запускается"));
    entries.open("trash", "a/x.md");
    await vi.waitFor(() => expect(entries.deleteState).toBe("unchecked"));
  });

  it("поздний ответ подсчёта закрытого диалога не попадает в следующий", async () => {
    let late: (plan: unknown) => void = () => {};
    api.entryPlanDelete.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    entries.open("trash", "a/x.md");
    entries.cancel();
    entries.open("trash", "./root.md");
    await vi.waitFor(() => expect(entries.deleteState).toBe("ready"));
    late({ status: "ok", folder: false, documents: 1, links_checked: true, links: 9, sources: [{ path: "docs/z.md", links: [{ line: 1, text: "z" }] }] });
    await Promise.resolve();
    expect(entries.deletePlan?.links).toBe(0);
  });

  it("частичная неудача остаётся списком в диалоге; повтор не перемещает второй раз", async () => {
    api.entryMove.mockResolvedValue({status:"partial",path:"docs/a/z.md",updated:["docs/root.md"],failed:[{path:"docs/busy.md",reason:"Файл занят"}]});
    entries.open("rename","a/x.md");
    await entries.submit("z.md");
    expect(entries.report).toEqual([{path:"docs/busy.md",reason:"Файл занят"}]);
    expect(entries.request).not.toBeNull();
    await entries.submit("z.md");
    expect(api.entryMove).toHaveBeenCalledTimes(1);
    expect(entries.request).toBeNull();
  });

  const withLinks = (token: string) => ({ status: "ok", path: "docs/a/z.md", token, documents: [{ path: "docs/root.md", edits: 1 }], warnings: [] });

  it("новое имя требует нового плана, отказ применения сбрасывает прежний", async () => {
    api.entryPlanMove.mockResolvedValueOnce(withLinks("first")).mockResolvedValueOnce(withLinks("second"));
    entries.open("rename","a/x.md");
    await entries.submit("z.md"); await entries.submit("other.md");
    expect(api.entryMove).not.toHaveBeenCalled();
    api.entryMove.mockResolvedValue({status:"error",kind:"invalid_move",message:"документы изменились"});
    await entries.submit("other.md");
    expect(api.entryMove).toHaveBeenLastCalledWith(project.path, "docs/a/x.md", "docs/a", "other.md", "second");
    expect(entries.preview).toBeNull(); expect(entries.error).toContain("изменились");
  });

  it("переименование с предупреждением ждёт второго нажатия; без правок токен берётся из нового плана", async () => {
    api.entryMove.mockResolvedValue({ status: "ok", path: "docs/a/y.md" });
    api.entryPlanMove.mockResolvedValueOnce({ status: "ok", path: "docs/a/z.md", token: "warned", documents: [], warnings: [{ path: "docs/root.md", line: 3 }] });
    entries.open("rename", "a/x.md");
    await entries.submit("z.md");
    expect(api.entryMove).not.toHaveBeenCalled();
    expect(entries.preview?.token).toBe("warned");
    await entries.submit("y.md");
    expect(api.entryMove).toHaveBeenCalledExactlyOnceWith(project.path, "docs/a/x.md", "docs/a", "y.md", "snapshot");
  });

  it("смена проекта, пока считается план, отменяет переименование без второго шага", async () => {
    api.entryPlanMove.mockImplementationOnce(async () => {
      app.current = "C:/Другой";
      return { status: "ok", path: "docs/a/z.md", token: "snapshot", documents: [], warnings: [] };
    });
    entries.open("rename", "a/x.md");
    await entries.submit("z.md");
    expect(api.entryMove).not.toHaveBeenCalled();
    expect(entries.error).toContain("Проект изменился");
  });

  it("смена проекта или корня после открытия диалога блокирует запись", async () => {
    entries.open("newDoc", "a");
    app.current = "C:/Другой";
    app.docsRoot = "manual";
    await entries.submit("новый");
    expect(api.entryCreateDoc).not.toHaveBeenCalled();
    expect(entries.error).toContain("Проект изменился");
    app.current = project.path;
    await entries.submit("новый");
    expect(api.entryCreateDoc).not.toHaveBeenCalled();
  });

  it("конфликт записи открытого документа блокирует перенос", async () => {
    const { editors } = await import("./editors.svelte");
    vi.spyOn(editors, "flush").mockResolvedValue([{ project: project.path, path: "docs/a/x.md" } as never]);
    entries.open("move", "a");
    await entries.submit("empty");
    expect(api.entryMove).not.toHaveBeenCalled();
    expect(entries.error).toContain("несохранённые правки в: docs/a/x.md.");
  });

  it("отказ называет мешающие документы, не больше трёх", async () => {
    const { editors } = await import("./editors.svelte");
    const paths = ["docs/root.md", "docs/b.md", "docs/c.md", "docs/d.md", "docs/e.md"];
    vi.spyOn(editors, "flush").mockResolvedValue(paths.map((path) => ({ project: project.path, path }) as never));
    entries.open("rename", "a");
    await entries.submit("z");
    expect(api.entryMove).not.toHaveBeenCalled();
    expect(entries.error).toContain("docs/root.md, docs/b.md, docs/c.md и ещё 2.");
    expect(entries.error).not.toContain("docs/d.md");
  });

  it("смена проекта во время записи буферов отменяет перенос", async () => {
    const { editors } = await import("./editors.svelte");
    vi.spyOn(editors, "flush").mockImplementation(async () => { app.current = "C:/Другой"; return []; });
    entries.open("move", "a");
    await entries.submit("empty");
    expect(api.entryMove).not.toHaveBeenCalled();
    expect(entries.error).toContain("Проект изменился");
  });
});
