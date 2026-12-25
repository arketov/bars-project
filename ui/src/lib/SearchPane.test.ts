import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import SearchPane from "./SearchPane.svelte";
import { app } from "./app.svelte";
import { buildTree } from "./tree";
import { BarsError, type SearchHit, type SearchOutput } from "./types";

let component: ReturnType<typeof mount>;
const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!;
const hit = (path: string, first: number, chain: string): SearchHit => ({
  path, module: "m", title: "Документ", heading_chain: chain, first_line: first, last_line: first + 4,
  text: "Возврат без чека возможен", score: 0.8, score_kind: "rerank",
});
const output = (results: SearchHit[], over: Partial<SearchOutput> = {}): SearchOutput => ({
  results, applied: { results: 5, candidates: 30, rerank_candidates: 15, min_score: 0.1, score_kind: "rerank", clamped: false },
  indexing: false, pending: 0, ...over,
});

beforeEach(() => {
  app.projects = [{ path: "C:/p", name: "Проект", docs_root: "docs", state: "ready", modules: [] }];
  app.current = "C:/p"; app.tree = []; app.selected = new Set(); app.query = "возврат";
  app.results = null; app.searchedQuery = ""; app.searching = false; app.searchError = null; app.searchUnsaved = [];
  app.waitingModel = false; app.waitedModel = false; app.searchSeconds = 0; app.searchCancelled = false; app.count = null; app.showScores = false;
  app.displayed = null; app.markedRequest = null; app.status = null;
  app.activity = null; app.selectionView = null; app.wtTrees = {};
  component = mount(SearchPane, { target: document.body }); flushSync();
});
afterEach(async () => { await unmount(component); document.body.replaceChildren(); vi.restoreAllMocks(); });

it("в поиске нет режимов, «В тексте», регистра, выражения и фильтра пути", () => {
  expect(document.querySelector('[aria-label="Режим поиска"]')).toBeNull();
  expect(document.querySelector('[aria-label="Учитывать регистр"]')).toBeNull();
  expect(document.querySelector('[aria-label="Регулярное выражение"]')).toBeNull();
  expect(document.querySelector('[aria-label="Фильтр пути текстового поиска"]')).toBeNull();
  expect(document.body.textContent).not.toContain("В тексте");
});

it("операторы: «Понято как» с чипами, «×» убирает оператор и ищет заново, «?» открывает таблицу", () => {
  const search = vi.spyOn(app, "search").mockResolvedValue(undefined);
  app.query = '"возврат без чека" -скидка папка:инструкции'; flushSync();
  const meta = document.querySelector(".qmeta")!;
  expect(meta.textContent).toContain("Понято как");
  expect([...meta.querySelectorAll(".chip")].map(c => c.className.replace("chip ", "").replace(/\s*svelte-\w+/g, ""))).toEqual(["phrase", "exclude", "path"]);
  meta.querySelectorAll<HTMLButtonElement>(".chip button")[1].click(); flushSync();
  expect(app.query).toBe('"возврат без чека" папка:инструкции'); expect(search).toHaveBeenCalled();
  app.query = "возврат"; flushSync();
  expect(document.querySelector(".qmeta .chip")).toBeNull();
  document.querySelector<HTMLButtonElement>('[aria-label="Как уточнить запрос"]')!.click(); flushSync();
  expect(document.querySelector(".pop")!.textContent).toContain("папка:инструкции");
});

it("выдача — карточки документов, итог «документа, разделов», баллы скрыты до переключателя и запоминаются", () => {
  app.results = output([hit("a.md", 1, "Документ/Сроки"), hit("a.md", 20, "Документ/Документы"), hit("b.md", 3, "Документ/Другое")]);
  app.searchedQuery = "возврат"; flushSync();
  expect(document.querySelectorAll("article.doc")).toHaveLength(2);
  expect(document.querySelector(".summary b")!.textContent).toBe("2 документа, 3 раздела");
  expect(document.querySelector(".score")).toBeNull();
  expect(document.querySelector(".tech")).toBeNull();
  const toggle = document.querySelector<HTMLInputElement>(".toggle input")!;
  toggle.click(); flushSync();
  expect(app.showScores).toBe(true);
  expect(document.querySelector(".score")).not.toBeNull();
  expect(document.querySelector(".tech")!.textContent).toContain("порог 0,10");
  expect(localStorage.getItem("bars-search-scores")).toBe("1");
});

it("score_kind none: оценка не рисуется, предупреждение «только по словам» с повтором", () => {
  const search = vi.spyOn(app, "search").mockResolvedValue(undefined);
  app.showScores = true;
  app.results = output([{ ...hit("a.md", 1, "Документ/Сроки"), score_kind: "none", score: 0 }], {
    applied: { results: 5, candidates: 30, rerank_candidates: 15, min_score: 0, score_kind: "none", clamped: false },
    semantic_error: "модель загружается",
  });
  app.searchedQuery = "возврат"; flushSync();
  expect(document.body.textContent).toContain("Результаты только по словам запроса");
  expect(document.querySelector(".score")!.textContent).toBe("—");
  button("Повторить с моделью").click(); expect(search).toHaveBeenCalled();
});

it("ожидание модели: баннер с кнопкой «Искать по словам сейчас»", () => {
  const words = vi.spyOn(app, "searchWords").mockResolvedValue(undefined);
  app.searching = true; app.waitingModel = true; flushSync();
  expect(document.body.textContent).toContain("Загружается модель поиска");
  button("Искать по словам сейчас").click(); expect(words).toHaveBeenCalled();
});

it("модель загрузилась, а поиск идёт: заглушки на месте, баннер скрыт без сдвига", () => {
  app.searching = true; app.waitingModel = true; app.waitedModel = true; flushSync();
  app.waitingModel = false; flushSync();
  expect(document.querySelectorAll(".skeleton")).toHaveLength(3);
  expect(document.querySelector(".model-wait")!.classList.contains("loaded")).toBe(true);
});

it("полоса обновления индекса стоит вне прокручиваемой выдачи", () => {
  vi.spyOn(app, "waitingOf").mockReturnValue(2);
  vi.spyOn(app, "documentsOf").mockReturnValue(10);
  app.projects[0].state = "ready"; app.results = output([hit("a.md", 1, "Документ/Сроки")]);
  app.current = null; flushSync(); app.current = "C:/p"; flushSync();
  expect(document.querySelector(".index-note")!.textContent).toContain("ждут 2 документа");
  expect(document.querySelector(".results")!.textContent).not.toContain("Идёт обновление индекса");
});

it("идёт поиск: секунды со второй и «Отменить», после отмены — «Поиск отменён»", () => {
  app.searching = true; flushSync();
  expect(document.querySelector(".searching")!.textContent).not.toContain(" с");
  app.searchSeconds = 3; flushSync();
  expect(document.querySelector(".searching")!.textContent).toContain("3 с");
  expect(document.body.textContent).not.toContain("Загружается модель поиска");
  button("Отменить").click(); flushSync();
  expect(app.searching).toBe(false);
  expect(document.body.textContent).toContain("Поиск отменён");
  expect(document.activeElement).toBe(document.querySelector("textarea"));
  const search = vi.spyOn(app, "search").mockResolvedValue(undefined);
  button("Повторить").click(); expect(search).toHaveBeenCalledTimes(1);
});

it("Escape при открытой таблице операторов закрывает только её и возвращает фокус на «?»", () => {
  const help = document.querySelector<HTMLButtonElement>('[aria-label="Как уточнить запрос"]')!;
  const outer = vi.fn();
  // Не на body: там же висит делегированный слушатель Svelte, и stopPropagation соседа на узле не отменяет.
  window.addEventListener("keydown", outer);
  help.click(); flushSync();
  const inside = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.querySelector<HTMLElement>(".pop")!.dispatchEvent(inside); flushSync();
  expect(inside.defaultPrevented).toBe(true);
  expect(outer).not.toHaveBeenCalled();
  expect(document.querySelector(".pop")).toBeNull();
  expect(document.activeElement).toBe(help);
  help.click(); flushSync();
  const inField = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.querySelector("textarea")!.dispatchEvent(inField); flushSync();
  expect(inField.defaultPrevented).toBe(true);
  expect(document.querySelector(".pop")).toBeNull();
  window.removeEventListener("keydown", outer);
});

it("пусто: кнопки только тех операторов, что есть в запросе", () => {
  const as = vi.spyOn(app, "searchAs").mockResolvedValue(undefined);
  app.results = output([]); app.searchedQuery = '"возврат без чека" -скидка'; flushSync();
  expect(document.querySelector(".empty h1")!.textContent).toBe("Ничего не нашлось");
  button("Без кавычек").click();
  expect(as).toHaveBeenCalledWith("возврат без чека -скидка");
  button("Без исключения").click();
  expect(as).toHaveBeenLastCalledWith('"возврат без чека"');
  expect([...document.querySelectorAll(".empty .acts button")].map(b => b.textContent)).toEqual(["Без кавычек", "Без исключения"]);
});

it("кнопки выдачи, исчезающие вместе с ней, отдают фокус полю запроса", () => {
  vi.spyOn(app, "search").mockResolvedValue(undefined);
  vi.spyOn(app, "searchAs").mockResolvedValue(undefined);
  vi.spyOn(app, "searchWords").mockResolvedValue(undefined);
  vi.spyOn(app, "retryModelSearch").mockResolvedValue(undefined);
  vi.spyOn(app, "searchWhole").mockResolvedValue(undefined);
  const field = document.querySelector("textarea")!;
  const press = (target: HTMLButtonElement) => {
    target.focus(); expect(document.activeElement).toBe(target);
    target.click(); flushSync();
    expect(document.activeElement, target.textContent ?? "").toBe(field);
  };
  app.query = "возврат -скидка"; flushSync();
  press(document.querySelector<HTMLButtonElement>(".chip button")!);
  app.count = 7; flushSync();
  press(button("по умолчанию"));
  app.results = output([hit("a.md", 1, "Документ/Сроки")], { semantic_error: "модель загружается", rerank_error: "провайдер не ответил" });
  app.searchedQuery = "возврат"; flushSync();
  press(button("Повторить с моделью"));
  press(button("Повторить оценку моделью"));
  app.results = output([]); app.searchedQuery = '"возврат без чека" -скидка папка:инструкции'; flushSync();
  press(button("Без кавычек"));
  press(button("Без исключения"));
  press(button("Весь проект"));
  app.results = null; app.searching = true; app.waitingModel = true; flushSync();
  press(button("Искать по словам сейчас"));
  app.searching = false; app.waitingModel = false;
  app.searchError = new BarsError("диск недоступен"); flushSync();
  press(button("Повторить"));
  app.searchError = new BarsError("модель загружается", "model_loading", -32603, { percent: 40 }); flushSync();
  press(button("Повторить сейчас"));
});

it("Enter запускает поиск, IME не запускает", () => {
  const search = vi.spyOn(app, "search").mockResolvedValue(undefined);
  const field = document.querySelector("textarea")!;
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
  expect(search).not.toHaveBeenCalled();
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(search).toHaveBeenCalledTimes(1);
});

it("после смены области прежняя выдача помечена; число результатов её не помечает", () => {
  app.tree = buildTree([{ path: "docs/adr/a.md", module: "adr", title: "А", chunks: 1 }], "docs");
  app.results = output([hit("docs/adr/a.md", 1, "Документ/Сроки")]);
  app.displayed = { requestId: "r1", project: "C:/p", query: "возврат", modules: [], files: [], limit: null };
  app.count = 7; flushSync();
  expect(document.body.textContent).not.toContain("относится к прежней области");
  app.selected = new Set(["adr"]); flushSync();
  expect(document.body.textContent).toContain("Выдача ниже относится к прежней области. Нажмите «Найти», чтобы искать в новой.");
  app.selected = new Set(); flushSync();
  expect(document.body.textContent).not.toContain("относится к прежней области");
});

it("те же галочки в worktree помечают прежнюю выдачу", () => {
  const tree = buildTree([{ path: "docs/features/a.md", module: "features", title: "А", chunks: 1 }], "docs");
  app.tree = tree; app.wtTrees = { "feature-x": tree }; app.selected = new Set(["features"]);
  app.results = output([hit("docs/features/a.md", 1, "Документ/Сроки")]);
  app.displayed = { requestId: "r1", project: "C:/p", query: "возврат", ...app.scope, limit: null, wt: null }; flushSync();
  expect(document.body.textContent).not.toContain("относится к прежней области");
  app.selectionView = "feature-x"; flushSync();
  expect(document.body.textContent).toContain("Выдача ниже относится к прежней области");
});

it("первая индексация видна до первого запроса; без задания и без документов на диске экрана нет", () => {
  app.tree = buildTree([{ path: "docs/a.md", module: "", title: "А", chunks: 0 }], "docs");
  const running = { project: "C:/p", docs_total: 0, docs_done: 0 };
  app.activity = { paused: false, running, queue: [], problems: [] } as unknown as typeof app.activity; flushSync();
  expect(document.querySelector(".empty h1")!.textContent).toBe("Проект индексируется впервые");
  expect(button("Ход индексации")).toBeDefined();
  app.searchCancelled = true; flushSync();
  expect(document.querySelector(".empty")).toBeNull();
  app.searchCancelled = false; app.activity = { paused: false, running: null, queue: [], problems: [] }; flushSync();
  expect(document.querySelector(".empty")).toBeNull();
  app.activity = { paused: false, running, queue: [], problems: [] } as unknown as typeof app.activity; app.tree = []; flushSync();
  expect(document.querySelector(".empty")).toBeNull();
  // Папка без документов — тоже проект без документации.
  app.tree = [{ path: "empty", name: "empty", label: "empty", kind: "module", chunks: 0, children: [] }]; flushSync();
  expect(document.querySelector(".empty")).toBeNull();
});

it("отметка «Добавлено в «Новые темы»» получает фокус вместо исчезнувшей кнопки", async () => {
  vi.spyOn(app, "markMissing").mockImplementation(async () => { app.markedRequest = "r1"; });
  app.results = output([hit("a.md", 1, "Документ/Сроки")]);
  app.displayed = { requestId: "r1", project: "C:/p", query: "возврат", modules: [], files: [], limit: null }; flushSync();
  button("Не хватило знаний").focus(); button("Не хватило знаний").click();
  await new Promise(resolve => setTimeout(resolve, 0)); flushSync();
  expect(document.activeElement).toBe(document.querySelector(".marked"));
});

it("баннер переиндексации называет модели без служебной приставки", () => {
  app.status = { model: { index: "builtin:BAAI/bge-m3", settings: "remote:text-embedding-3-small" } } as typeof app.status;
  app.projects[0].state = "reindex_required"; flushSync();
  expect(document.body.textContent).toContain("Индекс построен моделью BAAI/bge-m3, а в настройках выбрана text-embedding-3-small.");
  app.status = { model: { index: "builtin:bge", settings: "remote:bge" } } as typeof app.status; flushSync();
  expect(document.body.textContent).toContain("моделью bge (встроенная), а в настройках выбрана bge (удалённый провайдер)");
});

it("ошибка поиска ведёт в журнал, ошибка самого запроса — нет; сбой оценки ведёт в настройки моделей", () => {
  const settings = vi.spyOn(app, "openSettings").mockImplementation(() => {});
  app.searchError = new BarsError("диск недоступен"); flushSync();
  button("Открыть журнал").click(); expect(settings).toHaveBeenCalledWith("logs");
  app.searchError = new BarsError("в запросе нет ни одного слова", "invalid_params"); flushSync();
  expect(button("Открыть журнал")).toBeUndefined();
  app.searchError = null; app.results = output([], { rerank_error: "провайдер не ответил." }); app.searchedQuery = "возврат"; flushSync();
  expect(document.body.textContent).toContain("Причина: провайдер не ответил.");
  button("Открыть настройки").click(); expect(settings).toHaveBeenLastCalledWith("models");
});

it("модель грузится: процент меняется в том же баннере, «Отменить» снимает его и возвращает фокус в поле", () => {
  app.searchError = new BarsError("модель загружается", "model_loading", -32603, { percent: 40 }); flushSync();
  const banner = document.querySelector(".results .banner")!;
  expect(banner.textContent).toContain("Модель грузится, 40 %");
  app.searchError = new BarsError("модель загружается", "model_loading", -32603, { percent: 70 }); flushSync();
  expect(document.querySelector(".results .banner")).toBe(banner);
  expect(banner.textContent).toContain("Модель грузится, 70 %");
  button("Отменить").click(); flushSync();
  expect(document.body.textContent).toContain("Поиск отменён");
  expect(document.activeElement).toBe(document.querySelector("textarea"));
});

it("на паузе баннер ожидания и экран первой индексации называют паузу", () => {
  app.projects[0].modules = [{ name: "m", documents: 3 }];
  const queue = [{ project: "C:/p", name: "Проект", kind: "files", priority: "watch", files: 2 }];
  app.activity = { paused: true, running: null, queue, problems: [] } as unknown as typeof app.activity; flushSync();
  expect(document.querySelector(".index-note b")!.textContent).toBe("Индексация на паузе · ждут 2 документа");
  app.projects[0].modules = []; app.tree = buildTree([{ path: "docs/a.md", module: "", title: "А", chunks: 0 }], "docs"); flushSync();
  expect(document.querySelector(".empty h1")!.textContent).toBe("Проект: первая индексация на паузе");
});

it("переиндексация не заменяет подпись области", () => {
  app.projects[0].state = "reindex_required"; flushSync();
  expect(document.querySelector(".scope")!.textContent).toContain("всём проекте");
  expect(button("Найти").disabled).toBe(false);
});
