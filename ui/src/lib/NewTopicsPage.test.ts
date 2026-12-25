import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, type Component } from "svelte";
import NewTopicsPage from "./NewTopicsPage.svelte";
import ContextMenu from "./ContextMenu.svelte";
import Sidebar from "./Sidebar.svelte";
import { app } from "./app.svelte";
import { call, copyText } from "./api";
import type { TopicDetail, TopicSummary, TopicsList } from "./new-topics";
import { BarsError } from "./types";

vi.mock("./api", () => ({ call: vi.fn(), joinPath: vi.fn(), openPath: vi.fn(), pickFolder: vi.fn(), copyText: vi.fn(), folderTarget: vi.fn(), folderAction: vi.fn(), documentEditors: vi.fn(async () => []), documentAction: vi.fn(), inTauri: () => false }));
const invoke = vi.mocked(call);
const project = { name: "Проект", path: "C:/проект", docs_root: "docs", state: "ready" as const, modules: [] };
const mounted: ReturnType<typeof mount>[] = [];
const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(); } };
const summary = (id: number, over: Partial<TopicSummary> = {}): TopicSummary => ({
  id, revision: 1, title: `Вопрос ${id}`, status: "open", first_seen: 1_700_000_000, last_seen: 1_700_000_000 + id, observations: 2,
  sources: ["mcp"], reasons: ["empty_result"], variants: 1, ...over,
});
const detailOf = (topic: TopicSummary): TopicDetail => ({
  ...topic,
  variants_list: [{ id: topic.id * 10, text: topic.title, scope: "m=features;f=" }],
  checks: topic.status === "materials_found"
    ? [{ id: 1, topic_revision: topic.revision, at: 1_700_000_100, expanded: false, model: "m", params: "{}", conclusive: true, results: [{ variant_id: topic.id * 10, scope: "m=features;f=", outcome: "found", hits: [{ path: "docs/a.md", title: "Документ А", heading_chain: "А/Раздел", first_line: 3, last_line: 9, score: 0.8, score_kind: "rerank" }] }] }]
    : [],
});
let topics: TopicSummary[];
let enabled: boolean;
let listError: BarsError | null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function show(component: Component<any>) {
  const host = document.createElement("div");
  document.body.append(host);
  mounted.push(mount(component, { target: host }));
  flushSync();
  return host;
}
const button = (host: ParentNode, text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  topics = [summary(1), summary(2, { status: "materials_found", revision: 3 }), summary(3, { status: "resolved" })];
  enabled = true;
  listError = null;
  app.projects = [project];
  app.current = project.path;
  app.topicsOpen = true;
  app.topics.bind(null);
  app.topics.bind(project.path);
  invoke.mockImplementation(async (method, params) => {
    const id = Number((params as { id?: number }).id);
    switch (method) {
      case "new_topics_list": {
        if (listError) throw listError;
        const list: TopicsList = { enabled, generation: 1, topics, store_path: "C:/проект/.bars/new-topics.sqlite3", losses: 0 };
        return list;
      }
      case "new_topics_get": return detailOf(topics.find((t) => t.id === id)!);
      case "new_topics_check": return detailOf(topics.find((t) => t.id === id)!);
      case "new_topics_delete": topics = topics.filter((t) => t.id !== id); return { accepted: true };
      case "new_topics_set_status": return { revision: 9 };
      case "new_topics_settings": enabled = Boolean((params as { enabled: boolean }).enabled); return { enabled, generation: 2 };
      default: throw new Error(`unexpected ${method}`);
    }
  });
});
afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  app.topics.bind(null);
  app.view = "main";
  app.topicsOpen = false;
  app.projects = [];
  app.current = null;
  app.results = null;
  app.displayed = null;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

it("показывает список, по умолчанию только активные, и карточку выбранной темы", async () => {
  const host = show(NewTopicsPage);
  await settle();
  const rows = [...host.querySelectorAll(".topic")];
  expect(rows).toHaveLength(2);
  expect(host.textContent).not.toContain("Вопрос 3");
  expect(host.textContent).toContain("2 обращения");
  (rows[0] as HTMLButtonElement).click();
  await settle();
  expect(host.querySelector("h2")?.textContent).toContain("Вопрос 2");
  // Найденные материалы с путём и строками, решение остаётся за человеком.
  expect(host.textContent).toContain("docs/a.md:3–9");
  expect(button(host, "Знаний достаточно")).toBeDefined();
  expect(button(host, "Всё ещё не хватает")).toBeDefined();
  expect(host.textContent).toContain("Совпадения сами по себе не закрывают тему");
});

it("из карточки объединяет выбранную другую тему с проверкой обеих ревизий", async () => {
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => {
    if (method !== "new_topics_merge") return fallback(method, params);
    // jsdom не снимает фокус с выключенной кнопки, а браузер снимает.
    (document.activeElement as HTMLElement).blur();
    topics = topics.filter(t => t.id !== Number(params?.source_id));
    topics[0] = { ...topics[0], revision: 2, observations: 3 };
    return { revision: 2 };
  });
  const host = show(NewTopicsPage);
  await settle();
  await app.topics.select(1);
  await settle();
  const select = host.querySelector<HTMLSelectElement>('label select')!;
  const other = topics.find(t => t.id !== 1)!;
  select.value = String(other.id);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flushSync();
  button(host, "Объединить темы")!.focus();
  button(host, "Объединить темы")!.click();
  flushSync();
  const dialog = host.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Разъединить будет нельзя");
  expect(dialog.textContent).toContain(`Тема „${other.title}“ исчезнет`);
  expect(invoke).not.toHaveBeenCalledWith("new_topics_merge", expect.anything());
  button(dialog, "Объединить")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_merge", { project: "C:/проект", id: 1, revision: 1, source_id: other.id, source_revision: other.revision });
  expect(host.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(button(host, "Проверить знания"));
});

it("«Переименовать» ставит курсор в поле, а Escape возвращает фокус на кнопку", async () => {
  const host = show(NewTopicsPage);
  await settle();
  await app.topics.select(1);
  await settle();
  button(host, "Переименовать")!.click();
  await settle();
  const input = host.querySelector<HTMLInputElement>('[aria-label="Название темы"]')!;
  expect(document.activeElement).toBe(input);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  expect(document.activeElement).toBe(button(host, "Переименовать"));
});

it("в узкой панели фокус переходит на «К списку» и обратно на строку темы", async () => {
  const host = show(NewTopicsPage);
  await settle();
  const row = host.querySelector<HTMLButtonElement>('[data-new-topic-id="1"]')!;
  // CSS компонента в vitest не применяется: ширину панели изображает display кнопки.
  button(host, "К списку")!.style.display = "inline-flex";
  row.click();
  await settle();
  expect(document.activeElement).toBe(button(host, "К списку"));
  button(host, "К списку")!.click();
  await settle();
  expect(document.activeElement).toBe(row);
});

it("в широкой панели фокус остаётся на строке темы", async () => {
  const host = show(NewTopicsPage);
  await settle();
  const row = host.querySelector<HTMLButtonElement>('[data-new-topic-id="1"]')!;
  button(host, "К списку")!.style.display = "none";
  row.focus();
  row.click();
  await settle();
  expect(document.activeElement).toBe(row);
});

it("переключение фильтра показывает закрытые темы", async () => {
  const host = show(NewTopicsPage);
  await settle();
  button(host, "Закрытые")!.click();
  flushSync();
  expect([...host.querySelectorAll(".topic")].map((row) => row.textContent)).toEqual([expect.stringContaining("Вопрос 3")]);
});

it("пустой список объясняет, что здесь появится, а ошибка чтения не выглядит пустым списком", async () => {
  topics = [];
  const host = show(NewTopicsPage);
  await settle();
  expect(host.textContent).toContain("Новых тем пока нет");
  expect(host.textContent).toContain("Содержимое внешних чатов не читается");
  expect(host.textContent).toContain("собираются сами");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  enabled = false;
  await app.topics.load();
  await settle();
  expect(host.textContent).toContain("Включите сбор");
  expect(host.textContent).not.toContain("собираются сами");
  enabled = true;

  app.topics.bind(null);
  app.topics.bind(project.path);
  listError = new BarsError("не удалось открыть хранилище");
  await app.topics.load();
  await settle();
  const alert = host.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain("Не удалось прочитать список");
  expect(alert.textContent).toContain("не удалось открыть хранилище");
  expect(host.textContent).not.toContain("Новых тем пока нет");
  listError = null;
  button(alert as HTMLElement, "Повторить")!.click();
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("выключенный сбор виден постоянной плашкой, включается кнопкой, старые темы остаются", async () => {
  enabled = false;
  const host = show(NewTopicsPage);
  await settle();
  expect(host.textContent).toContain("Сбор новых тем выключен");
  expect(host.querySelectorAll(".topic")).toHaveLength(2);
  button(host, "Включить сбор")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_settings", { project: project.path, enabled: true });
  expect(host.textContent).not.toContain("Сбор новых тем выключен");
});

it("проверка идёт с ревизией темы; «весь проект» — отдельная явная кнопка при исходной области", async () => {
  const host = show(NewTopicsPage);
  await settle();
  (host.querySelectorAll(".topic")[1] as HTMLButtonElement).click();
  await settle();
  button(host, "Проверить знания")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_check", { project: project.path, id: 1, revision: 1, expand: false });
  button(host, "Проверить по всему проекту")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_check", { project: project.path, id: 1, revision: 1, expand: true });
});

it("удаление просит подтверждения: фокус на «Отмена», отмена ничего не удаляет", async () => {
  const host = show(NewTopicsPage);
  await settle();
  (host.querySelectorAll(".topic")[0] as HTMLButtonElement).click();
  await settle();
  const opener = button(host, "Удалить…")!;
  opener.focus();
  opener.click();
  flushSync();
  const dialog = document.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Новый запрос может добавить её снова");
  expect(document.activeElement?.textContent).toBe("Отмена");
  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  flushSync();
  await Promise.resolve();
  expect(document.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(invoke.mock.calls.some(([method]) => method === "new_topics_delete")).toBe(false);

  button(host, "Удалить…")!.click();
  flushSync();
  button(document.querySelector("dialog")!, "Удалить")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_delete", { project: project.path, id: 2, revision: 3 });
  expect(host.textContent).not.toContain("Вопрос 2");
  // «Удалить…» исчезла вместе с темой: фокус на соседней строке, а не на body.
  expect(document.activeElement).toBe(host.querySelector('[data-new-topic-id="1"]'));
});

it("после очистки списка фокус остаётся в его управлении", async () => {
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => {
    if (method !== "new_topics_clear") return fallback(method, params);
    topics = [];
    return { accepted: true };
  });
  const host = show(NewTopicsPage);
  await settle();
  button(host, "Очистить список…")!.click();
  flushSync();
  button(document.querySelector("dialog")!, "Очистить")!.click();
  await settle();
  expect(host.querySelectorAll(".topic")).toHaveLength(0);
  expect(host.querySelector(".pane.list")!.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBeInstanceOf(HTMLButtonElement);
});

it("«Проверить все» показывает N из M и позволяет остановиться", async () => {
  const host = show(NewTopicsPage);
  await settle();
  const gates: Array<() => void> = [];
  invoke.mockImplementation(async (method, params) => {
    if (method === "new_topics_check") { await new Promise<void>((resolve) => gates.push(resolve)); return detailOf(topics.find((t) => t.id === (params as { id: number }).id)!); }
    return { enabled, generation: 1, topics, store_path: "p", losses: 0 } satisfies TopicsList;
  });
  button(host, "Проверить все")!.click();
  await settle();
  expect(host.querySelector(".progress")?.textContent).toContain("1 из 2");
  button(host, "Остановить")!.click();
  flushSync();
  gates[0]();
  await settle();
  expect(host.querySelector(".progress")).toBeNull();
  expect(gates).toHaveLength(1);
});

it("после проверки, решения и включения сбора фокус не остаётся на странице без цели", async () => {
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => {
    // jsdom не снимает фокус с выключенной кнопки, а браузер снимает.
    if (method === "new_topics_check" || method === "new_topics_set_status" || method === "new_topics_settings") (document.activeElement as HTMLElement).blur();
    if (method === "new_topics_set_status") {
      topics = topics.map((t) => (t.id === Number(params?.id) ? { ...t, status: "resolved" as const, revision: t.revision + 1 } : t));
    }
    return fallback(method, params);
  });
  enabled = false;
  const host = show(NewTopicsPage);
  await settle();
  const press = async (name: string) => {
    const pressed = button(host, name)!;
    pressed.focus();
    pressed.click();
    await settle();
  };
  await press("Включить сбор");
  expect(document.activeElement).toBe(button(host, "Проверить все"));
  (host.querySelectorAll(".topic")[0] as HTMLButtonElement).click();
  await settle();
  await press("Проверить знания");
  expect(document.activeElement).toBe(button(host, "Проверить знания"));
  await press("Знаний достаточно");
  expect(button(host, "Знаний достаточно")).toBeUndefined();
  expect(document.activeElement).toBe(button(host, "Проверить знания"));
});

it("«Проверить все»: фокус идёт на «Остановить», после пакета — обратно", async () => {
  const host = show(NewTopicsPage);
  await settle();
  const gates: Array<() => void> = [];
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => {
    if (method === "new_topics_check") await new Promise<void>((resolve) => gates.push(resolve));
    return fallback(method, params);
  });
  const all = button(host, "Проверить все")!;
  all.focus();
  all.click();
  await settle();
  expect(document.activeElement).toBe(button(host, "Остановить"));
  gates[0]();
  await settle();
  gates[1]();
  await settle();
  expect(host.querySelector(".progress")).toBeNull();
  expect(document.activeElement).toBe(button(host, "Проверить все"));
});

it("первая строка дерева «Новые темы» стоит выше всех папок, не зависит от фильтра документов и открывает экран", async () => {
  app.view = "main";
  app.topicsOpen = false;
  app.activePanel = "search";
  app.tree = [];
  app.topics.bind(null);
  app.topics.bind(project.path);
  const host = show(Sidebar);
  await app.topics.load(true);
  await settle();
  const row = host.querySelector<HTMLButtonElement>(".topics-row")!;
  // Строка первая в дереве: выше всех папок и корневых документов.
  expect(host.querySelector(".tree")!.firstElementChild).toBe(row);
  expect(row.querySelector("input[type=checkbox]")).toBeNull();
  expect(row.getAttribute("aria-label")).toBe("Новые темы: активных 2");
  app.filter = "нет такого документа";
  flushSync();
  expect(host.querySelector(".topics-row")).not.toBeNull();
  const selectedBefore = app.selected;
  row.click();
  flushSync();
  expect(app.view).toBe("main");
  expect(app.topicsOpen).toBe(true);
  expect(app.selected).toBe(selectedBefore);
  // Открытой панели мало: строка подсвечена, пока панель активна.
  expect(host.querySelector(".topics-row")?.getAttribute("aria-current")).toBeNull();
  app.activePanel = "topics"; flushSync();
  expect(host.querySelector(".topics-row")?.getAttribute("aria-current")).toBe("true");
  app.activePanel = "search"; flushSync();
  expect(host.querySelector(".topics-row")?.getAttribute("aria-current")).toBeNull();
  expect(app.topicsOpen).toBe(true);
  app.filter = "";
});

it("меню темы копирует исходный запрос, а не переименованный заголовок или выделение", async () => {
  const original = "Как настроить поиск?\nПолная исходная формулировка";
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => method === "new_topics_get"
    ? { ...detailOf(topics[0]), variants_list: [{ id: 10, text: original, scope: "project" }] }
    : fallback(method, params));
  const host = show(NewTopicsPage);
  const menu = show(ContextMenu);
  await settle();
  const row = host.querySelector('[data-new-topic-id="1"]')!;
  row.querySelector(".ttitle")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent?.trim())).toEqual(["Скопировать запрос", "Закрыть тему"]);
  button(menu, "Скопировать")!.click();
  await settle();
  expect(copyText).toHaveBeenCalledWith(original);
  expect(app.topics.selectedId).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("new_topics_delete", expect.anything());
});

it("Закрыть удаляет именно тему под правой кнопкой без выбора и подтверждения", async () => {
  const host = show(NewTopicsPage);
  const menu = show(ContextMenu);
  await settle();
  await app.topics.select(2);
  const row = host.querySelector<HTMLButtonElement>('[data-new-topic-id="1"]')!;
  row.focus();
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  button(menu, "Закрыть")!.click();
  await settle();
  expect(invoke).toHaveBeenCalledWith("new_topics_delete", { project: project.path, id: 1, revision: 1 });
  expect(host.querySelector('[data-new-topic-id="1"]')).toBeNull();
  // Строка с фокусом удалена: фокус на первой оставшейся теме, а не на body.
  expect(document.activeElement).toBe(host.querySelector('[data-new-topic-id="2"]'));
  expect(app.topics.selectedId).toBe(2);
  expect(host.querySelector("dialog[open]")).toBeNull();
});

it("ошибка удаления сохраняет тему; смена проекта закрывает меню", async () => {
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => {
    if (method === "new_topics_delete") throw new BarsError("Нет доступа");
    return fallback(method, params);
  });
  const host = show(NewTopicsPage);
  const menu = show(ContextMenu);
  await settle();
  const row = host.querySelector('[data-new-topic-id="1"]')!;
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  button(menu, "Закрыть")!.click();
  await settle();
  expect(host.querySelector('[data-new-topic-id="1"]')).not.toBeNull();
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  app.current = null;
  flushSync();
  expect(menu.querySelector('[role="menu"]')).toBeNull();
});

it("Shift+F10 открывает меню; ошибка буфера не удаляет тему", async () => {
  vi.mocked(copyText).mockRejectedValueOnce(new Error("Буфер недоступен"));
  const host = show(NewTopicsPage);
  const menu = show(ContextMenu);
  await settle();
  const row = host.querySelector<HTMLButtonElement>('[data-new-topic-id="1"]')!;
  row.focus();
  row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
  await settle();
  expect(document.activeElement?.textContent?.trim()).toBe("Скопировать запрос");
  button(menu, "Скопировать")!.click();
  await settle();
  expect(host.querySelector('[data-new-topic-id="1"]')).not.toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("new_topics_delete", expect.anything());
});

it("ответ удаления из старого проекта не сбрасывает выбранную тему нового проекта", async () => {
  const fallback = invoke.getMockImplementation()!;
  let finish!: (value: unknown) => void;
  invoke.mockImplementation(async (method, params) => method === "new_topics_delete"
    ? new Promise(resolve => { finish = resolve; }) : fallback(method, params));
  await app.topics.load();
  const pending = app.topics.remove(1);
  app.topics.bind("C:/другой");
  await app.topics.load();
  await app.topics.select(1);
  finish({ accepted: true });
  expect(await pending).toBe(false);
  expect(app.topics.selectedId).toBe(1);
  expect(app.topics.detail?.id).toBe(1);
});

it("счётчик строки при ошибке чтения — прочерк, а не ноль", async () => {
  app.view = "main";
  listError = new BarsError("нет доступа");
  app.topics.bind(null);
  app.topics.bind(project.path);
  const host = show(Sidebar);
  await app.topics.load(true);
  await settle();
  expect(host.querySelector(".topics-row .ct")?.textContent).toBe("—");
});

it("показывает исходный rerank и причину неполной проверки без cosine-результатов", async () => {
  const detail = detailOf(summary(1));
  detail.variants_list[0].original_params = '{"score_kind":"rerank","min_score":0.18}';
  detail.checks = [{ id: 1, topic_revision: 1, at: 1_700_000_100, expanded: false, model: "m", conclusive: false,
    params: JSON.stringify({ score_kind: "cosine", min_score: 0.24, variants: [{ variant_id: 10, applied: { score_kind: "cosine", min_score: 0.24 }, rerank_error: "rerank-модель ещё загружается" }] }),
    results: [{ variant_id: 10, scope: "project", outcome: "incomplete", reason: "rerank_unavailable", hits: [] }],
  }];
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (method, params) => method === "new_topics_get" ? detail : fallback(method, params));
  const host = show(NewTopicsPage);
  await settle();
  await app.topics.select(1);
  await settle();
  expect(host.textContent).toContain("Исходный поиск: оценка модели · порог 0,18");
  expect(host.textContent).toContain("Эта проверка: оценка по близости · порог 0,24");
  expect(host.textContent).toContain("Проверка неполная");
  expect(host.textContent).toContain("rerank-модель ещё загружается");
  expect(host.querySelectorAll(".source")).toHaveLength(0);
  expect(host.textContent).not.toContain("Есть материалы");
});
