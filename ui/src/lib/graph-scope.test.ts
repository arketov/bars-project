import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import { app } from "./app.svelte";
import { graphScope } from "./graph-scope.svelte";
import { buildTree } from "./tree";
import SearchPane from "./SearchPane.svelte";
import { BarsError, type SearchOutput } from "./types";

vi.mock("./api", () => ({ call: vi.fn(async () => ({})), inTauri: () => true, joinPath: async (a: string, b: string) => `${a}/${b}`, openPath: vi.fn(), pickFolder: vi.fn(), copyText: vi.fn() }));

const documents = ["adr/a.md", "adr/b.md", "features/c.md", "features/d.md"].map((p) => ({ path: `docs/${p}`, module: p.split("/")[0], title: p, chunks: 2 }));
const output = { results: [], applied: { score_kind: "cosine", min_score: 0.3 } } as unknown as SearchOutput;
const displayed = (modules: string[]) => ({ requestId: "r1", project: "C:/a", query: "очередь", modules, files: [], limit: null });

let component: ReturnType<typeof mount> | null = null;
let target: HTMLDivElement;

beforeEach(() => {
  app.projects = [{ path: "C:/a", name: "A", docs_root: "docs", state: "ready", modules: [] }];
  app.current = "C:/a";
  app.docsRoot = "docs";
  app.tree = buildTree(documents, "docs");
  app.selected = new Set(["adr"]);
  app.selectionView = null;
  app.selectionHint = null;
  app.worktrees = [];
  app.query = "очередь";
  app.results = output;
  app.displayed = displayed(["adr"]);
  app.searchedQuery = "очередь";
  app.searching = false;
  app.searchError = null;
  app.searchCancelled = false;
  app.view = "graph";
  graphScope.state = null;
  target = document.createElement("div");
  document.body.append(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  graphScope.state = null;
  app.current = null;
  app.projects = [];
  app.results = null;
  app.displayed = null;
});

it("«Искать в подграфе» заменяет область документами подграфа и не запускает поиск; возврат восстанавливает всё", () => {
  const result = graphScope.apply(["docs/adr/b.md", "docs/features/c.md", "docs/features/c.md"]);
  expect(result).toEqual({ ok: true, documents: 2, skipped: 0 });
  expect([...app.selected].sort()).toEqual(["adr/b.md", "features/c.md"]);
  expect(graphScope.active?.documents).toBe(2);
  expect(app.view).toBe("main");
  // Запрос и параметры не менялись, прежняя выдача на месте, но она относится к прежней области.
  expect(app.query).toBe("очередь");
  expect(app.results).toEqual(output);
  graphScope.restore();
  expect([...app.selected]).toEqual(["adr"]);
  expect(app.results).toEqual(output);
  expect(app.displayed?.modules).toEqual(["adr"]);
  expect(graphScope.active).toBeNull();
});

it("отмена, ошибка и идущий поиск временной области не заслоняют и не перезаписывают возвращённую выдачу", () => {
  const cancel = vi.spyOn(app, "cancelSearch");
  for (const after of [
    () => { app.results = null; app.searchCancelled = true; },
    () => { app.results = null; app.searchError = new BarsError("диск недоступен"); },
    () => { app.results = null; app.searching = true; },
  ]) {
    graphScope.apply(["docs/adr/b.md"]);
    after();
    graphScope.restore();
    expect([app.searching, app.searchCancelled, app.searchError]).toEqual([false, false, null]);
    expect(app.results).toEqual(output);
  }
  expect(cancel).toHaveBeenCalledTimes(3);
  cancel.mockRestore();
});

it("поиск, не ответивший до перехода из графа, после возврата запускается заново в прежней области", () => {
  const seen: unknown[] = [];
  const search = vi.spyOn(app, "search").mockImplementation(async (options) => { seen.push([options, [...app.selected], app.query, app.searchedQuery, app.searchError?.kind]); });
  app.results = null;
  app.displayed = null;
  app.searching = true;
  graphScope.apply(["docs/adr/b.md"]);
  graphScope.restore();
  app.searching = false;
  app.searchError = new BarsError("модель загружается", "model_loading");
  app.query = "набрано позже";
  graphScope.apply(["docs/adr/b.md"]);
  app.searchError = null;
  graphScope.restore();
  expect(seen).toEqual([
    [undefined, ["adr"], "очередь", "очередь", undefined],
    // Автоповтор: ищется отправленный запрос, экран «модель грузится» остаётся.
    [{ retry: true }, ["adr"], "набрано позже", "очередь", "model_loading"],
  ]);
  search.mockRestore();
});

it("ошибка и отмена прежнего поиска возвращаются вместе с областью, поиск не повторяется", () => {
  const search = vi.spyOn(app, "search").mockResolvedValue();
  const error = new BarsError("диск недоступен");
  app.results = null;
  app.searchError = error;
  graphScope.apply(["docs/adr/b.md"]);
  app.searchError = null;
  app.results = output;
  graphScope.restore();
  expect([app.searchError, app.results]).toEqual([error, null]);
  app.searchError = null;
  app.searchCancelled = true;
  graphScope.apply(["docs/adr/b.md"]);
  app.searchCancelled = false;
  graphScope.restore();
  expect(app.searchCancelled).toBe(true);
  expect(search).not.toHaveBeenCalled();
  search.mockRestore();
});

it("вторая замена не перезаписывает исходную область; возврат ведёт к первой", () => {
  graphScope.apply(["docs/adr/a.md"]);
  graphScope.apply(["docs/features/d.md", "docs/features/c.md"]);
  expect(graphScope.active?.documents).toBe(2);
  graphScope.restore();
  expect([...app.selected]).toEqual(["adr"]);
});

it("выбор в worktree: область из графа относится к основному checkout, возврат ведёт обратно в worktree", () => {
  app.worktrees = [{ name: "feature-x" }] as unknown as typeof app.worktrees;
  app.selectionView = "feature-x";
  graphScope.apply(["docs/adr/a.md"]);
  expect(app.selectionView).toBeNull();
  graphScope.apply(["docs/adr/b.md"]);
  graphScope.restore();
  expect([app.selectionView, [...app.selected]]).toEqual(["feature-x", ["adr"]]);
});

it("worktree исчез, пока действовала область из графа: его выбор не возвращается", () => {
  app.worktrees = [{ name: "feature-x" }] as unknown as typeof app.worktrees;
  app.selectionView = "feature-x";
  graphScope.apply(["docs/adr/a.md"]);
  app.worktrees = [];
  graphScope.restore();
  expect([app.selectionView, app.selected.size]).toEqual([null, 0]);
});

it("удалённые и внешние документы исключаются с причиной; если пригодных нет, область не меняется", () => {
  const partly = graphScope.apply(["docs/adr/a.md", "docs/gone.md", "outside/zzz.md"]);
  expect(partly).toEqual({ ok: true, documents: 1, skipped: 2 });
  graphScope.restore();
  const none = graphScope.apply(["docs/gone.md"]);
  expect(none.ok).toBe(false);
  expect(none.ok === false && none.reason).toContain("нет документов");
  expect([...app.selected]).toEqual(["adr"]);
  expect(graphScope.active).toBeNull();
});

it("ручная правка галочек и смена проекта явно завершают временную область", () => {
  graphScope.apply(["docs/adr/a.md"]);
  app.toggleNode("features", true);
  expect(graphScope.active).toBeNull();
  graphScope.restore();
  expect(app.selected.has("features")).toBe(true);
  graphScope.apply(["docs/adr/a.md"]);
  app.current = "C:/other";
  expect(graphScope.active).toBeNull();
});

it("над поиском видны область из графа и «Вернуть прежнюю область»; выдача помечена как прежняя; фокус уходит в поле запроса", async () => {
  component = mount(SearchPane, { target });
  flushSync();
  expect(target.querySelector(".graph-scope")).toBeNull();
  graphScope.apply(["docs/adr/b.md", "docs/features/c.md"]);
  await tick();
  flushSync();
  const banner = target.querySelector(".graph-scope")!;
  expect(banner.textContent).toContain("2 документа");
  expect(target.textContent).toContain("Выдача ниже относится к прежней области");
  await new Promise((r) => setTimeout(r, 0));
  expect(document.activeElement).toBe(target.querySelector("textarea"));
  banner.querySelector<HTMLButtonElement>("button")!.click();
  await tick();
  flushSync();
  expect(target.querySelector(".graph-scope")).toBeNull();
  expect(target.textContent).not.toContain("относится к прежней области");
});
