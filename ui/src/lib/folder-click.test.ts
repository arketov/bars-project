import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import TreeRow from "./TreeRow.svelte";
import { app } from "./app.svelte";
import { buildTree } from "./tree";
import { rovingRows, treeState } from "./tree-state.svelte";

vi.mock("./api", () => ({ call: vi.fn(), joinPath: (a: string, b: string) => `${a}/${b}`, openPath: vi.fn(), pickFolder: vi.fn(), inTauri: () => false }));

describe("Клик по папке открывает её Index.md (Т-32)", () => {
  afterEach(() => { document.body.innerHTML = ""; vi.restoreAllMocks(); });
  it("клик по имени открывает Index.md и раскрывает папку; чекбокс не меняется", () => {
    app.tree = buildTree([
      { path: "docs/модуль/Index.md", module: "модуль", title: "Index", chunks: 1 },
      { path: "docs/модуль/a.md", module: "модуль", title: "a", chunks: 1 },
    ], "docs");
    const open = vi.spyOn(app, "openDocument").mockResolvedValue(undefined as never);
    const el = document.createElement("div"); document.body.append(el);
    const c = mount(TreeRow, { target: el, props: { node: app.tree[0] } }); flushSync();
    el.querySelector<HTMLElement>(".nm")!.click(); flushSync();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "docs/модуль/Index.md" }), true);
    expect(el.querySelector(".kids")).not.toBeNull();
    expect(el.querySelector<HTMLInputElement>("input")!.checked).toBe(false);
    void unmount(c);
  });
});

describe("Дерево: открытый документ, раскрытие и клавиатура", () => {
  const tree = () => buildTree([
    { path: "docs/модуль/Index.md", module: "модуль", title: "Обзор", chunks: 1 },
    { path: "docs/модуль/a.md", module: "модуль", title: "a", chunks: 1 },
  ], "docs");
  const show = (props: Record<string, unknown>) => {
    const el = document.createElement("div"); el.className = "tree"; document.body.append(el);
    const c = mount(TreeRow, { target: el, props: props as never }); flushSync();
    return { el, c };
  };
  afterEach(() => { document.body.innerHTML = ""; treeState.expanded.clear(); treeState.shown = null; });

  it("подсвечен файл открытой вкладки того же вида; одноимённый файл worktree — отдельно", () => {
    app.tree = tree();
    const main = show({ node: app.tree[0], forceOpen: true });
    const copy = show({ node: app.tree[0], forceOpen: true, wt: "ветка" });
    const chosen = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[aria-selected="true"]')].map((row) => row.dataset.treeNode);
    treeState.shown = { id: "document:docs/модуль/a.md", wt: null, path: "docs/модуль/a.md" }; flushSync();
    expect(chosen(main.el)).toEqual(["модуль/a.md"]);
    expect(chosen(copy.el)).toEqual([]);
    treeState.shown = { id: "x", wt: "ветка", path: "docs/модуль/a.md" }; flushSync();
    expect(chosen(main.el)).toEqual([]);
    expect(chosen(copy.el)).toEqual(["модуль/a.md"]);
    expect(main.el.querySelector('[data-tree-node="модуль/Index.md"] .filename')!.getAttribute("title")).toBe("Обзор — docs/модуль/Index.md");
    void unmount(main.c); void unmount(copy.c);
  });

  it("раскрытие переживает размонтирование строки; под фильтром стрелка его не меняет", () => {
    app.tree = tree();
    const first = show({ node: app.tree[0] });
    first.el.querySelector<HTMLButtonElement>(".caret")!.click(); flushSync();
    void unmount(first.c);
    const filtered = show({ node: app.tree[0], forceOpen: true });
    filtered.el.querySelector<HTMLButtonElement>(".caret")!.click(); flushSync();
    void unmount(filtered.c);
    expect(show({ node: app.tree[0] }).el.querySelector(".kids")).not.toBeNull();
  });

  it("в порядке Tab ровно одна строка; свёрнутая активная уступает первой", async () => {
    app.tree = tree();
    const { el, c } = show({ node: app.tree[0], forceOpen: false });
    const roving = rovingRows(el);
    const stops = () => [...el.querySelectorAll<HTMLElement>("[tabindex], button, input")].filter((item) => item.tabIndex === 0);
    const caret = el.querySelector<HTMLButtonElement>(".caret")!;
    expect(stops()).toEqual([el.querySelector(".row")]);
    caret.click(); flushSync(); await Promise.resolve();
    const child = el.querySelector<HTMLElement>('[data-tree-node="модуль/a.md"]')!;
    child.focus();
    expect(stops()).toEqual([child]);
    caret.click(); flushSync(); await Promise.resolve();
    expect(stops()).toEqual([el.querySelector(".row")]);
    roving.destroy(); void unmount(c);
  });
});
