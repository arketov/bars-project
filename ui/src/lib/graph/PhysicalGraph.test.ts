import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import PhysicalGraph from "./PhysicalGraph.svelte";
import GraphTab from "../GraphTab.svelte";
import { app } from "../app.svelte";
import { BarsError } from "../types";
import { physicalFixture as buildPhysicalFixture } from "../mock-physical";
import { queryFixture } from "../mock-query";
import { buildTree } from "../tree";
import { graphScope } from "../graph-scope.svelte";
import { Layout } from "./layout";

// Большой набор нужен только проверкам порций и пределов, не браузерному макету.
const modules = ["adr", "features", "manual"];
const documents = Array.from({ length: 36 }, (_, i) => ({
  path: `docs/${modules[i % 3]}/doc-${String(i).padStart(2, "0")}.md`,
  module: modules[i % 3], title: `Документ ${i}: ${modules[i % 3]}`,
  chunks: i === 7 ? 120 : 2 + (i % 5) * 2,
}));
const physicalFixture = (params: Record<string, unknown>) => buildPhysicalFixture(params, documents);

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../api", () => ({
  call: rpc,
  inTauri: () => true,
  joinPath: async (a: string, b: string) => a + "/" + b,
  openPath: vi.fn(),
  pickFolder: vi.fn(),
}));

let component: ReturnType<typeof mount> | null = null;
let target: HTMLDivElement;
const physicalCalls = () => rpc.mock.calls.filter((c) => c[0] === "graph_physical").map((c) => c[1].request);
const statusCalls = () => rpc.mock.calls.filter((c) => c[0] === "graph_status").length;
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await tick();
    await new Promise((r) => setTimeout(r, 5));
  }
  flushSync();
};
const panel = () => target.querySelector<HTMLElement>(".pg")!;
const button = (text: string) => [...target.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().startsWith(text));

beforeEach(() => {
  localStorage.clear();
  rpc.mockReset();
  app.projects = [{ path: "C:/a", name: "A", docs_root: "docs", state: "ready", modules: [] }];
  app.current = "C:/a";
  app.tree = [];
  app.selected = new Set();
  app.selectionView = null;
  app.graphFocus = null;
  app.activeDocument = null;
  app.results = null;
  app.displayed = null;
  app.searching = false;
  app.searchError = null;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "partial", snapshot: "mock-snapshot-0001", active_job: null, source_count: 36, error: null, method: "x" };
    if (method === "graph_physical") return physicalFixture(params);
    if (method === "graph_query_slice") return queryFixture(params, documents);
    return {};
  });
  target = document.createElement("div");
  document.body.append(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  app.current = null;
  app.projects = [];
  app.status = null;
  app.windowVisibility(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("native hiding pauses layout and status without document.visibilitychange", async () => {
  const hold = vi.spyOn(Layout.prototype, "hold");
  vi.useFakeTimers();
  component = mount(PhysicalGraph, { target });
  await vi.advanceTimersByTimeAsync(100);
  app.windowVisibility(false);
  flushSync();
  expect(hold).toHaveBeenLastCalledWith(true);
  rpc.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(statusCalls()).toBe(0);
  app.windowVisibility(true);
  flushSync();
  expect(hold).toHaveBeenLastCalledWith(false);
  // Появление на экране читает состояние сразу, не дожидаясь таймера.
  expect(statusCalls()).toBe(1);
});

it("в простое состояние графа читается раз в 20 секунд, а смена ревизии индекса — сразу", async () => {
  vi.useFakeTimers();
  component = mount(PhysicalGraph, { target });
  await vi.advanceTimersByTimeAsync(100);
  rpc.mockClear();
  await vi.advanceTimersByTimeAsync(19_000);
  expect(statusCalls()).toBe(0);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(statusCalls()).toBe(1);
  const mark = (updated_at: string) => ({ path: "C:/a", state: "ready" as const, updated_at, pending: 0, model: { index: null, settings: "m" }, last_error: null, watching: true });
  app.status = mark("2026-01-01T00:00:00Z");
  flushSync();
  rpc.mockClear();
  app.status = mark("2026-01-01T00:00:05Z");
  flushSync();
  expect(statusCalls()).toBe(1);
});

it("пока идёт построение, состояние читается раз в 2 секунды и не поверх незаконченного запроса", async () => {
  let hang = false;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") {
      if (hang) return new Promise(() => {});
      return { state: "building", job_state: "running", snapshot: "mock-snapshot-0001", active_job: "job-7" };
    }
    if (method === "graph_physical") return physicalFixture(params);
    return {};
  });
  vi.useFakeTimers();
  component = mount(PhysicalGraph, { target });
  await vi.advanceTimersByTimeAsync(100);
  rpc.mockClear();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(statusCalls()).toBe(1);
  hang = true;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(statusCalls()).toBe(2);
});

it("показывает остановку и ошибки файлов, продолжает явным построением", async () => {
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "ready", freshness: "current", completeness: "partial", job_state: "stopped", snapshot: "mock-snapshot-0001", active_job: null, paused: true, file_errors_total: 1, file_errors: [{ path: "docs/Ошибка.md", code: "invalid_utf8", message: "Файл не является UTF-8" }] };
    if (method === "graph_physical") return physicalFixture(params);
    return {};
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.textContent).toContain("Построение остановлено");
  expect(target.textContent).toContain("Граф актуален");
  expect(target.textContent).toContain("Есть известные пропуски");
  expect(target.textContent).toContain("Файлов с ошибками: 1");
  expect(target.textContent).toContain("Ошибка.md: Файл не является UTF-8");
  expect(button("Остановить построение")!.disabled).toBe(true);
  expect(button("Продолжить")!.disabled).toBe(false);
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  const select = target.querySelector<HTMLSelectElement>('[aria-label="Слой для обновления"]')!;
  select.value = "structure";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  button("Продолжить")!.click();
  await settle();
  expect(rpc.mock.calls.some(c => c[0] === "graph_build" && c[1].layer === "structure")).toBe(true);
});

it("загружает срез проекта с начальными пределами и показывает документы, режимы и счётчики", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  const request = physicalCalls()[0];
  expect(request).toMatchObject({ limits: { max_documents: 500, max_chunks: 500, max_edges: 4000 }, expanded: [], snapshot: null, scope: { modules: [], files: [] } });
  expect(panel().dataset.loaded).toBe("true");
  expect(panel().dataset.nodes).toBe("36");
  expect(target.textContent).toContain("Документы 36 из 36");
  const radios = [...target.querySelectorAll('[role="radio"]')].map((b) => b.textContent!.replace(/\s+/g, " ").trim());
  expect(radios.some((r) => r.startsWith("Ссылки"))).toBe(true);
  expect(radios.some((r) => r.startsWith("По смыслу ") || r === "По смыслу")).toBe(true);
  // По умолчанию режим «Ссылки»: на карте только ссылки.
  expect(panel().dataset.mode).toBe("links");
  expect(Number(panel().dataset.links)).toBeGreaterThan(0);
});

it("словарь графа скрывает хеш и неизвестные коды в подсказках (ISS-59)", async () => {
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "ready", snapshot: "mock-snapshot-0001", active_job: null, method: "x" };
    if (method === "graph_physical") {
      const value = physicalFixture(params);
      value.truncated = true;
      value.limit_reasons = ["nodes", "future_limit"];
      value.layers.markdown_link.state = "future_state" as typeof value.layers.markdown_link.state;
      value.layers.markdown_link.note = "Some(FutureState)";
      return value;
    }
    return {};
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.textContent).toContain("достигнут предел числа узлов");
  expect(target.textContent).toContain("причина ограничения не определена");
  expect(target.textContent).toContain("состояние не определено");
  expect(target.textContent).not.toMatch(/mock-snapshot|future_limit|future_state|Some\(FutureState\)|reduced motion/);
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  expect(target.textContent).toContain("Версия графа");
  expect(target.querySelector('[title="mock-snapshot-0001"]')).not.toBeNull();
});

it("мини-граф при открытом документе показывает его локальный граф: документ и соседей по ссылкам (Т-43, раунд 27)", async () => {
  const slice = await physicalFixture({ request: { scope: { modules: [], files: [] }, limits: { max_documents: 500, max_chunks: 500, max_edges: 4000, max_bytes: 1 << 20 }, expanded: [], snapshot: null } });
  const links = slice.edges.filter((e) => e.kind === "markdown_link");
  const focus = links[0].from;
  const neighbours = new Set([focus, ...links.filter((e) => e.from === focus).map((e) => e.to), ...links.filter((e) => e.to === focus).map((e) => e.from)]);
  app.activeDocument = slice.nodes[focus].path;
  target.className = "mini";
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(Number(panel().dataset.nodes)).toBe(neighbours.size);
  expect(target.textContent).toContain("Локальный граф");
  expect(target.textContent).toContain(slice.nodes[focus].label);
  // Другой документ — граф перестраивается вокруг него; без документа — общий вид проекта.
  app.activeDocument = null;
  await settle();
  expect(panel().dataset.nodes).toBe("36");
});

it("смена режима перекладывает связи и сохраняется отдельно для полного графа", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  const links = Number(panel().dataset.links);
  [...target.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent!.includes("Все связи"))!.click();
  await settle();
  expect(panel().dataset.mode).toBe("all");
  expect(Number(panel().dataset.links)).toBeGreaterThan(links);
  expect(JSON.parse(localStorage.getItem("bars.graph.v3.full.C:/a")!).mode).toBe("all");
  expect(localStorage.getItem("bars.graph.v3.mini.C:/a")).toBeNull();
});

it("раскрытие документа запрашивает его чанки порциями по 50 на том же снимке", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  target.querySelector<HTMLButtonElement>('[aria-label="Показать списком"]')!.click();
  await settle();
  const row = [...target.querySelectorAll<HTMLButtonElement>(".list li button")].find((b) => b.textContent!.includes("Документ 7:"))!;
  row.click();
  await settle();
  button("Раскрыть разделы (120)")!.click();
  await settle();
  let request = physicalCalls().at(-1)!;
  expect(request.expanded).toEqual([{ document: "doc-7", shown: 50 }]);
  expect(request.snapshot).toBe("mock-snapshot-0001");
  expect(target.textContent).toContain("Показано 50 из 120 разделов");
  expect(target.textContent).toMatch(/По смыслу · разделы\s*\d+/);
  button("Ещё 50")!.click();
  await settle();
  request = physicalCalls().at(-1)!;
  expect(request.expanded).toEqual([{ document: "doc-7", shown: 100 }]);
  button("Свернуть разделы")!.click();
  await settle();
  expect(target.textContent).not.toContain("Показано 100 из 120 чанков");
});

it("усечённый срез объясняет причину и продолжается увеличением пределов на том же снимке", async () => {
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "partial", snapshot: "mock-snapshot-0001", active_job: null };
    const request = params.request as { limits: { max_documents: number } };
    return physicalFixture({ ...params, request: { ...request, limits: { ...request.limits, max_documents: Math.min(request.limits.max_documents, 12) } } });
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.textContent).toContain("Граф усечён");
  expect(target.textContent).toContain("документов показано 12 из 36");
  button("Показать ещё")!.click();
  await settle();
  expect(physicalCalls().at(-1)!.limits.max_documents).toBe(1000);
  expect(physicalCalls().at(-1)!.snapshot).toBe("mock-snapshot-0001");
});

it("устаревший снимок при раскрытии приводит к повторной загрузке без снимка", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  let first = true;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "partial", snapshot: "mock-snapshot-0001", active_job: null };
    if (first && (params.request as { snapshot: string | null }).snapshot) {
      first = false;
      throw new BarsError("снимок графа устарел", "snapshot_expired");
    }
    return physicalFixture(params);
  });
  target.querySelector<HTMLButtonElement>('[aria-label="Показать списком"]')!.click();
  await settle();
  [...target.querySelectorAll<HTMLButtonElement>(".list li button")].find((b) => b.textContent!.includes("Документ 7:"))!.click();
  await settle();
  button("Раскрыть разделы (120)")!.click();
  await settle();
  const sent = physicalCalls();
  expect(sent.at(-2)!.snapshot).toBe("mock-snapshot-0001");
  expect(sent.at(-1)!.snapshot).toBeNull();
  expect(panel().dataset.loaded).toBe("true");
});

it("граф не построен: показывает состояние и ставит построение, а не пустую карту", async () => {
  rpc.mockImplementation(async (method: string) => {
    if (method === "graph_status") return { state: "stale", snapshot: null, active_job: null };
    if (method === "graph_physical") throw new BarsError("граф ещё не готов: документы изменились после построения, граф ждёт обновления", "graph_not_ready");
    return {};
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.textContent).toContain("Граф ещё не построен или устарел");
  button("Обновить граф")!.click();
  await settle();
  expect(rpc.mock.calls.some((c) => c[0] === "graph_build")).toBe(true);
});

it("смена проекта сбрасывает модель и отбрасывает поздний ответ прежнего", async () => {
  app.projects = [
    { path: "C:/a", name: "A", docs_root: "docs", state: "ready", modules: [] },
    { path: "C:/b", name: "B", docs_root: "docs", state: "ready", modules: [] },
  ];
  const gate = { release: () => {} };
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "partial", snapshot: "mock-snapshot-0001", active_job: null };
    if (params.project === "C:/a") await new Promise<void>((r) => (gate.release = r));
    return physicalFixture({ ...params, request: { ...(params.request as object), limits: { max_documents: params.project === "C:/a" ? 20 : 8, max_chunks: 500, max_edges: 4000, max_bytes: 1 << 20 } } });
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  app.current = "C:/b";
  await settle();
  gate.release();
  await settle();
  expect(panel().dataset.nodes).toBe("8");
});

it("«В графе» из мини-графа выбирает узел в полном графе", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  app.graphFocus = "doc-3";
  await settle();
  expect(app.graphFocus).toBeNull();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 3");
});

const searchHit = (doc: number, score: number) => ({ path: `docs/${["adr", "features", "manual"][doc % 3]}/doc-${String(doc).padStart(2, "0")}.md`, module: "m", title: `Документ ${doc}`, heading_chain: "Раздел", first_line: 1, last_line: 4, text: "", score, score_kind: "rerank" as const });
const finishSearch = (id: string, query: string, docs: number[]) => {
  app.searching = false;
  app.searchError = null;
  app.results = { results: docs.map((d, i) => searchHit(d, 0.95 - i * 0.1)), applied: { results: docs.length, candidates: 50, rerank_candidates: 50, min_score: 0.1, score_kind: "rerank", clamped: false }, indexing: false, pending: 0 };
  app.displayed = { requestId: id, project: "C:/a", query, modules: [], files: [], limit: null };
};

it("выдача по worktree и выбор в worktree не дают вида запроса: граф есть только у основного checkout", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  finishSearch("r1", "как работает граф", [3, 7, 11]);
  app.displayed = { ...app.displayed!, wt: "feature-x" };
  app.selectionView = "feature-x";
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();
  // Галочки перенесли в worktree уже после поиска по основному checkout.
  app.displayed = { ...app.displayed!, requestId: "r2", wt: null };
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();
  expect(rpc.mock.calls.filter(([method]) => method === "graph_query_slice")).toHaveLength(0);
});

it("вид запроса: после поиска граф перестраивается вокруг запроса, «Общий вид» возвращает проект, новый поиск включает вид снова", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(panel().dataset.nodes).toBe("36");
  expect(target.querySelector(".qbar")).toBeNull();

  finishSearch("r1", "как работает граф", [3, 7, 11]);
  await settle();
  expect(target.querySelector(".qbar")).not.toBeNull();
  expect(target.querySelector(".qbar")!.textContent).toContain("Запрос «как работает граф»");
  expect(target.querySelector(".qbar")!.textContent).toContain("3 результата");
  expect(target.querySelector(".qbar")!.textContent).toContain("Оценка модели");
  // Запрос, три результата и их окружение; не весь проект.
  const nodes = Number(panel().dataset.nodes);
  expect(nodes).toBeGreaterThanOrEqual(4);
  expect(nodes).toBeLessThan(36);
  expect(target.textContent).toContain("Запрос: 3 результата");
  // Связь запроса с каждым результатом видна, даже в режиме «Ссылки».
  expect(Number(panel().dataset.links)).toBeGreaterThanOrEqual(3);
  // Граф ничего не запрашивал у воркера заново ради запроса.
  expect(physicalCalls()).toHaveLength(1);

  button("Общий вид")!.click();
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();
  expect(panel().dataset.nodes).toBe("36");
  expect(target.textContent).toContain("Показать запрос в графе");

  button("Показать запрос в графе")!.click();
  await settle();
  expect(target.querySelector(".qbar")).not.toBeNull();

  button("Общий вид")!.click();
  await settle();
  finishSearch("r2", "другой запрос", [5]);
  await settle();
  expect(target.querySelector(".qbar")!.textContent).toContain("другой запрос");

  app.results = null;
  app.displayed = null;
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();
  expect(panel().dataset.nodes).toBe("36");
  app.searching = false;
});

it("вкладка графа показывает единую панель с анализом без прежнего экрана (ISS-55)", async () => {
  component = mount(GraphTab, { target });
  await settle();
  expect(panel()).not.toBeNull();
  expect(target.querySelector('[aria-label="Ещё"]')).toBeNull();
  const analysis = button("Анализ")!;
  analysis.click();
  await settle();
  expect([...target.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim())).toEqual([
    "Контекст задачиисточники по ролям под задачу",
    "Обзор темтемы проекта и их представители",
    "Аудит связейизоляты, неразрешённые ссылки, кандидаты",
  ]);
  expect(target.textContent).not.toContain("прежний экран");
  expect(target.textContent).not.toContain("← Карта графа");
});

it("«Открыть связи и основания» из выдачи включает вид запроса, даже если из него вышли в общий вид (ISS-55)", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  finishSearch("r1", "как работает граф", [3, 7]);
  await settle();
  button("Общий вид")!.click();
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();

  app.graphShowQuery = true;
  await settle();
  expect(target.querySelector(".qbar")).not.toBeNull();
  expect(app.graphShowQuery).toBe(false);
  app.results = null;
  app.displayed = null;
  await settle();
  app.searching = false;
});

it("глубина окружения 0 оставляет запрос и результаты, пока идёт новый поиск прежний вид остаётся", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  finishSearch("r1", "запрос", [3, 7]);
  await settle();
  const depth1 = Number(panel().dataset.nodes);
  [...target.querySelectorAll<HTMLButtonElement>(".depth button")].find((b) => b.textContent === "0")!.click();
  await settle();
  expect(panel().dataset.nodes).toBe("3");
  expect(depth1).toBeGreaterThan(3);
  // Поиск начался: результаты окна обнулены, но вид остаётся до завершения.
  app.searching = true;
  app.results = null;
  await settle();
  expect(target.querySelector(".qbar")).not.toBeNull();
  app.results = null;
  app.displayed = null;
  app.searching = false;
  await settle();
  expect(target.querySelector(".qbar")).toBeNull();
});

it("Rust получает область завершённого поиска, смена режима связей не вызывает IPC", async () => {
  component = mount(PhysicalGraph, { target }); await settle();
  finishSearch("projection", "индексация", [3, 7]); await settle();
  const calls = () => rpc.mock.calls.filter(c => c[0] === "graph_query_slice");
  expect(calls()).toHaveLength(1);
  expect(calls()[0][1].request).toMatchObject({id:"projection",scope:{modules:[],files:[]},depth:1,fanout:4,max_nodes:200});
  target.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="false"]')?.click(); await settle();
  expect(calls()).toHaveLength(1);
});
it("поздний ответ прежнего поиска не заменяет новый граф", async () => {
  component = mount(PhysicalGraph, { target }); await settle();
  const previous = rpc.getMockImplementation()!;
  let finish!: (value: unknown) => void;
  let oldParams: Record<string, unknown> = {};
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_query_slice" && (params.request as {id:string}).id === "old") { oldParams=params; return new Promise(resolve => {finish=resolve;}); }
    return previous(method, params);
  });
  finishSearch("old", "старый запрос", [3]); await settle();
  finishSearch("new", "новый запрос", [7]); await settle();
  expect(target.querySelector(".qbar")?.textContent).toContain("новый запрос");
  finish(queryFixture(oldParams, documents)); await settle();
  expect(target.querySelector(".qbar")?.textContent).toContain("новый запрос");
});
it("ошибка нового среза видна, предыдущий граф и результаты остаются", async () => {
  component = mount(PhysicalGraph, { target }); await settle();
  finishSearch("kept", "сохранённый запрос", [3]); await settle();
  const previous = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_query_slice") throw new BarsError("снимок графа устарел", "snapshot_expired");
    return previous(method,params);
  });
  const depth = target.querySelector<HTMLButtonElement>('.qbar [role="radio"][aria-checked="false"]')!;
  depth.click(); await settle();
  expect(target.querySelector('[role="alert"]')?.textContent).toContain("снимок графа устарел");
  // Строка лежит поверх карты, а не колонкой рядом с панелью.
  expect(target.querySelector('.stage [role="alert"]')).not.toBeNull();
  expect(target.querySelector(".qbar")?.textContent).toContain("сохранённый запрос");
});
it("возврат к уже загруженной глубине отменяет поздний ответ новой глубины", async () => {
  component=mount(PhysicalGraph,{target});await settle();finishSearch("depth-race","индекс",[3]);await settle();
  const original=Number(panel().dataset.nodes);
  const previous=rpc.getMockImplementation()!;let finish!: (v:unknown)=>void;let pending:Record<string,unknown>={};
  rpc.mockImplementation(async (method:string,params:Record<string,unknown>)=>{
    if(method==="graph_query_slice"){pending=params;return new Promise(resolve=>{finish=resolve;});}return previous(method,params);
  });
  const depths=()=>[...target.querySelectorAll<HTMLButtonElement>('.qbar .depth button')];
  depths().find(b=>b.textContent==='0')!.click();await settle();
  depths().find(b=>b.textContent==='1')!.click();await settle();
  finish(queryFixture(pending,documents));await settle();
  expect(Number(panel().dataset.nodes)).toBe(original);
});

it("возврат из запроса восстанавливает выбранный узел общего вида", async () => {
  component = mount(PhysicalGraph, {target}); await settle();
  app.graphFocus = "doc-3"; await settle();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 3");
  finishSearch("return-selection", "очередь", [7]); await settle();
  button("Общий вид")!.click(); await settle();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 3");
});
it("явная карточка выбирает результат именно в срезе запроса", async () => {
  component = mount(PhysicalGraph, {target}); await settle();
  finishSearch("card-focus", "очередь", [7]); await settle();
  button("Общий вид")!.click(); await settle();
  app.graphFocus = searchHit(7, .8).path;
  app.graphShowQuery = true;
  await settle();
  expect(app.graphFocus).toBeNull();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 7");
  // Раздел и строки фрагмента стоят на разных строках.
  expect(target.querySelector(".inspector .conns li.frag")).not.toBeNull();
});

it("полный граф открывается на открытом документе: узел выбран, действия над документом доступны по причине (ISS-58)", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 4");
  const row = target.querySelector('[aria-label="Действия над документом"]')!;
  expect(row.textContent).toContain("Документ 4");
  expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Что рядом", "Кто ссылается", "Путь до…", "Что затронет правка"]);
  // Все четыре действия подключены (2.3.6, 2.3.8) и доступны у документа.
  for (const id of ["nearby", "inbound", "path", "impact"]) expect(row.querySelector<HTMLButtonElement>(`[data-action="${id}"]`)!.disabled).toBe(false);
  // Смена активного документа уже открытую вкладку не перебрасывает.
  app.activeDocument = "docs/manual/doc-05.md";
  await settle();
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 4");
});

it("без документа вкладка открывается картой проекта и подсказывает, что выбрать; завершённый поиск важнее документа (OQ-204)", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.querySelector(".inspector h3")?.textContent).toBe("Выберите документ");
  expect(target.querySelector(".entry-hint")?.textContent).toContain("Выберите документ на карте");
  expect([...target.querySelectorAll<HTMLButtonElement>(".entry-actions button")].every((b) => b.disabled)).toBe(true);
  await unmount(component);
  component = null;
  app.activeDocument = "docs/adr/doc-03.md";
  finishSearch("s1", "очередь", [2, 5]);
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.querySelector(".qbar")).not.toBeNull();
  expect(target.querySelector(".inspector h3")?.textContent).not.toContain("Документ 3");
});

it("«Обновить граф» и «Остановить построение» — разные кнопки; во время построения доступна только остановка (ISS-56)", async () => {
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "graph_status") return { state: "building", freshness: "stale", completeness: "unknown", job_state: "running", snapshot: "mock-snapshot-0001", active_job: "job-7", source_count: 36, error: null, method: "x" };
    if (method === "graph_physical") return physicalFixture(params);
    return {};
  });
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(button("Обновить граф")!.disabled).toBe(true);
  expect(button("Остановить построение")!.disabled).toBe(false);
  button("Остановить построение")!.click();
  await settle();
  expect(rpc.mock.calls.some((c) => c[0] === "graph_cancel" && c[1].job_id === "job-7")).toBe(true);
  expect(rpc.mock.calls.some((c) => c[0] === "graph_build")).toBe(false);
});

it("служебные сведения и слой обновления лежат в настройках графа, а не на первом экране", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(target.textContent).not.toContain("Версия графа");
  expect(target.querySelector('[aria-label="Слой для обновления"]')).toBeNull();
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  expect(target.querySelector('[aria-label="Настройки графа"].pop, section[aria-label="Настройки графа"]')).not.toBeNull();
  expect(target.querySelector(".facts")?.textContent).toContain("Версия графа");
  expect(target.querySelector('[aria-label="Слой для обновления"]')).not.toBeNull();
});

const act = async (id: string) => {
  target.querySelector<HTMLButtonElement>(`.entry-actions [data-action="${id}"]`)!.click();
  await settle();
};
const strip = (name: string) => target.querySelector<HTMLElement>(`.qbar[aria-label="${name}"]`);
const find = async (text: string) => {
  const input = target.querySelector<HTMLInputElement>('[aria-label="Найти узел графа"]')!;
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
};

it("«Что рядом»: карта перекладывается вокруг документа, глубина растёт до 3, «Общий вид» возвращает всё", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("nearby");
  expect(strip("Локальный граф")?.textContent).toContain("Локальный граф «Документ 4: features»");
  expect(panel().dataset.nodes).toBe("3");
  const depth = (d: string) => [...target.querySelectorAll<HTMLButtonElement>('.qbar[aria-label="Локальный граф"] .depth button')].find((b) => b.textContent === d)!;
  expect(depth("1").getAttribute("aria-checked")).toBe("true");
  depth("2").click();
  await settle();
  expect(panel().dataset.nodes).toBe("5");
  depth("3").click();
  await settle();
  expect(Number(panel().dataset.nodes)).toBeGreaterThan(5);
  expect(Number(panel().dataset.nodes)).toBeLessThan(36);
  // Выбор центра сохранён, вид запроса и область поиска не затронуты.
  expect(target.querySelector(".inspector h3")?.textContent).toContain("Документ 4");
  expect(rpc.mock.calls.some((c) => c[0] === "graph_query_slice")).toBe(false);
  button("Общий вид")!.click();
  await settle();
  expect(strip("Локальный граф")).toBeNull();
  expect(panel().dataset.nodes).toBe("36");
});

it("«Кто ссылается»: читает индекс ссылок, помечает источники вне карты и открывает источник на строке ссылки", async () => {
  const previous = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "links_of") return { known: true, outgoing: [], incoming: [{ path: "docs/adr/doc-03.md", title: "Документ 3: adr", lines: [4, 9] }, { path: "docs/outside/zzz.md", lines: [2] }] };
    return previous(method, params);
  });
  app.activeDocument = "docs/features/doc-04.md";
  const open = vi.spyOn(app, "openDocument").mockResolvedValue(undefined);
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("inbound");
  expect(rpc.mock.calls.find((c) => c[0] === "links_of")![1]).toEqual({ project: "C:/a", path: "docs/features/doc-04.md" });
  const box = target.querySelector<HTMLElement>('.viewbox[aria-label="Кто ссылается"]')!;
  expect(strip("Кто ссылается")?.textContent).toContain("2 документа");
  expect(box.textContent).toContain("Документ 3: adr");
  expect(box.textContent).toContain("строки 4, 9");
  expect(box.textContent).toContain("zzz.md · строки 2 · вне карты");
  expect(box.textContent).toContain("не доказанные зависимости");
  box.querySelectorAll(".conns > li")[1].querySelector("button")!.click();
  expect(open).toHaveBeenCalledWith({ path: "docs/outside/zzz.md", title: "zzz", first_line: 2, last_line: 2 });
  open.mockRestore();
  button("Общий вид")!.click();
  await settle();
  expect(target.querySelector('.viewbox[aria-label="Кто ссылается"]')).toBeNull();
});

it("«Кто ссылается»: ошибка чтения не превращается в «никто не ссылается», пустой ответ назван пустым", async () => {
  const previous = rpc.getMockImplementation()!;
  let fail = true;
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "links_of") {
      if (fail) throw new Error("индекс ссылок занят");
      return { known: true, outgoing: [], incoming: [] };
    }
    return previous(method, params);
  });
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("inbound");
  const box = () => target.querySelector<HTMLElement>('.viewbox[aria-label="Кто ссылается"]')!.textContent!;
  expect(box()).toContain("индекс ссылок занят");
  expect(box()).toContain("Это не значит, что ссылок нет");
  expect(box()).not.toContain("Ни один документ не ссылается");
  fail = false;
  [...target.querySelectorAll<HTMLButtonElement>(".viewbox button")].find((b) => b.textContent === "Повторить")!.click();
  await settle();
  expect(box()).toContain("Ни один документ не ссылается на «Документ 4: features»");
});

it("«Путь до…»: вторая вершина выбирается в поиске узла; путь по карте с шагами, вариантами и подписью «не зависимость»", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("path");
  expect(strip("Путь по карте")?.textContent).toContain("выберите второй документ");
  expect(button("Отмена")).toBeDefined();
  await find("Документ 6:");
  const bar = strip("Путь по карте")!;
  expect(bar.textContent).toContain("Документ 4: features → Документ 6: adr");
  expect(bar.textContent).toContain("2 шага");
  expect(bar.textContent).toContain("вариант 1 из");
  expect(target.textContent).toContain("Путь по карте показывает соседство на карте, а не зависимость");
  const steps = target.querySelectorAll('.viewbox[aria-label="Шаги пути"] li');
  expect(steps.length).toBe(2);
  expect(steps[0].textContent).toContain("1. Документ 4: features → Документ 5");
  expect(steps[0].textContent).toContain("Открыть основание");
  // Карта не двигается: число узлов прежнее, локальный вид не включался.
  expect(panel().dataset.nodes).toBe("36");
  expect(strip("Локальный граф")).toBeNull();
  button("Общий вид")!.click();
  await settle();
  expect(strip("Путь по карте")).toBeNull();
});

it("«Путь до…»: нет пути в режиме — причина и «Искать во всех связях»; Escape отменяет выбор второй вершины", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("path");
  panel().querySelector("canvas")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  expect(strip("Путь по карте")).toBeNull();
  await act("path");
  await find("Документ 21:");
  expect(strip("Путь по карте")!.textContent).toContain("В режиме «Ссылки» пути не длиннее 6 шагов нет");
  button("Искать во всех связях")!.click();
  await settle();
  expect(panel().dataset.mode).toBe("all");
  expect(strip("Путь по карте")!.textContent).toContain("вариант 1 из");
});

const pressMap = async (init: KeyboardEventInit) => {
  panel().querySelector("canvas")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  await settle();
};

it("«Путь до…»: стрелки только переносят выбор, второй документ подтверждает Enter", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("path");
  const chosen = () => target.querySelector(".inspector header h3")!.textContent!;
  const start = chosen();
  // Сосед есть не в каждую сторону: первая стрелка, сдвинувшая выбор.
  for (const key of ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"]) {
    await pressMap({ key });
    expect(strip("Путь по карте")!.textContent).toContain("выберите второй документ");
    if (chosen() !== start) break;
  }
  const end = chosen();
  expect(end).not.toBe(start);
  await pressMap({ key: "Enter" });
  expect(strip("Путь по карте")!.textContent).toContain(`${start} → ${end}`);
  expect(chosen()).toBe(start);
  // Разделы не раскрывались.
  expect(panel().dataset.nodes).toBe("36");
});

it("O на карте открывает источник выбранного документа в любой раскладке, а в поле поиска — нет", async () => {
  const open = vi.spyOn(app, "openDocument").mockResolvedValue(undefined);
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  target.querySelector('[aria-label="Найти узел графа"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", bubbles: true }));
  expect(open).not.toHaveBeenCalled();
  await pressMap({ key: "щ", code: "KeyO" });
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "docs/features/doc-04.md", focus: true }));
});

it("меню «Анализ» ходит стрелками, Home и End, Tab его закрывает", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  const menu = target.querySelector<HTMLButtonElement>(".analysis-menu")!;
  menu.click();
  await settle();
  const press = (key: string) => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); flushSync(); };
  const item = () => document.activeElement?.getAttribute("data-analysis");
  press("ArrowDown");
  expect(item()).toBe("topics");
  press("End");
  expect(item()).toBe("audit");
  press("ArrowDown");
  expect(item()).toBe("context");
  press("ArrowUp");
  expect(item()).toBe("audit");
  press("Home");
  expect(item()).toBe("context");
  press("Tab");
  expect(target.querySelector(".pop.menu")).toBeNull();
  expect(document.activeElement).toBe(menu);
});

it("подграф: «В подграф» в инспекторе, «Выбрать весь локальный граф» и «Искать в подграфе» заменяют область поиска документами подграфа (2.3.7)", async () => {
  app.tree = buildTree(documents, "docs");
  app.docsRoot = "docs";
  app.selected = new Set();
  app.activeDocument = "docs/features/doc-04.md";
  graphScope.state = null;
  component = mount(PhysicalGraph, { target });
  await settle();
  expect(strip("Подграф")).toBeNull();
  const mark = () => [...target.querySelectorAll<HTMLButtonElement>(".inspector .actions button")].find((b) => b.textContent === "В подграф" || b.textContent === "Из подграфа")!;
  mark().click();
  await settle();
  expect(strip("Подграф")?.textContent).toContain("Подграф: 1 узел · 1 документ");
  expect(mark().textContent).toBe("Из подграфа");
  await act("nearby");
  button("Выбрать весь локальный граф")!.click();
  await settle();
  expect(strip("Подграф")?.textContent).toContain("Подграф: 3 узла · 3 документа");
  // Область ещё прежняя, поиск не запускался.
  expect([...app.selected]).toEqual([]);
  expect(rpc.mock.calls.some((c) => c[0] === "search")).toBe(false);
  button("Искать в подграфе")!.click();
  await settle();
  expect(app.view).toBe("main");
  expect([...app.selected].length).toBe(3);
  expect([...app.selected].every((p) => /^(adr|features|manual)\/doc-\d+\.md$/.test(p))).toBe(true);
  expect(graphScope.active?.documents).toBe(3);
  expect(rpc.mock.calls.some((c) => c[0] === "search")).toBe(false);
  graphScope.restore();
  expect([...app.selected]).toEqual([]);
});

it("подграф: «Очистить» снимает отметки; запрос в подграф не попадает", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  [...target.querySelectorAll<HTMLButtonElement>(".inspector .actions button")].find((b) => b.textContent === "В подграф")!.click();
  await settle();
  expect(strip("Подграф")).not.toBeNull();
  button("Очистить")!.click();
  await settle();
  expect(strip("Подграф")).toBeNull();
});

it("узел документа в списке графа размечен как строка дерева и получает меню файла", async () => {
  app.tree = buildTree(documents, "docs");
  app.docsRoot = "docs";
  component = mount(PhysicalGraph, { target });
  await settle();
  target.querySelector<HTMLButtonElement>('[aria-label="Показать списком"]')?.click();
  await settle();
  const row = target.querySelector<HTMLElement>('[aria-label="Узлы графа"] button')!;
  expect(row.dataset.menuKind).toBe("file");
  expect(row.dataset.treeKind).toBe("file");
  expect(row.dataset.documentPath).toMatch(/^docs\//);
  expect(row.dataset.treeNode).toBeTruthy();
});

it("Shift+F10 на карте открывает меню выбранного документа, без выбора — нет", async () => {
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (store, key) => (key in store ? store[key] : () => ({ width: 0, addColorStop() {} })),
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  app.tree = buildTree(documents, "docs");
  app.docsRoot = "docs";
  component = mount(PhysicalGraph, { target });
  await settle();
  const canvas = target.querySelector("canvas")!;
  const seen: (string | undefined)[] = [];
  const listen = (event: Event) => seen.push((event.target as HTMLElement).dataset.documentPath);
  window.addEventListener("contextmenu", listen);
  const press = (init: KeyboardEventInit) => { canvas.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); flushSync(); };
  press({ key: "F10", shiftKey: true });
  expect(seen).toEqual([]);
  press({ key: "ArrowRight" });
  press({ key: "F10", shiftKey: true });
  window.removeEventListener("contextmenu", listen);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatch(/^docs\//);
});

/** jsdom не раскладывает страницу: размер и верх холста задаются вручную, отрисовка читается по вызовам `arc`. */
function fakeStage() {
  let resize: ResizeObserverCallback = () => {};
  let top = 0;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe() {} unobserve() {} disconnect() {}
  });
  const arcs: [number, number][] = [];
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (store, key) => (key === "arc" ? (x: number, y: number) => arcs.push([x, y]) : key === "clearRect" ? () => (arcs.length = 0) : key in store ? store[key] : () => ({ width: 0, addColorStop() {} })),
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  return {
    arcs,
    size(height: number, offsetTop: number) {
      top = offsetTop;
      Object.defineProperty(target.querySelector(".stage")!, "offsetTop", { get: () => top, configurable: true });
      resize([{ contentRect: { width: 800, height } } as ResizeObserverEntry], {} as ResizeObserver);
    },
  };
}

it("открытый документ стоит в центре карты по координатам после раскладки, а не рассева", async () => {
  const stage = fakeStage();
  // Без подтверждения кадра порция расчёта — единственная: после неё узлы не двигаются.
  vi.spyOn(Layout.prototype, "frameDone").mockImplementation(() => {});
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  flushSync();
  stage.size(600, 0);
  await settle();
  expect(stage.arcs.some(([x, y]) => Math.abs(x - 400) < 0.01 && Math.abs(y - 300) < 0.01)).toBe(true);
});

it("полоса над картой не двигает узлы на экране, холст перерисован в том же вызове", async () => {
  const stage = fakeStage();
  component = mount(PhysicalGraph, { target });
  flushSync();
  stage.size(600, 0);
  await settle();
  target.querySelector<HTMLButtonElement>('[aria-label="Остановить движение"]')!.click();
  await settle();
  // Повторный тот же размер перерисовывает сразу: снимок отвечает последним координатам.
  stage.size(600, 0);
  const before = stage.arcs.map(([x, y]) => [x, y]);
  expect(before.length).toBeGreaterThan(0);
  stage.size(559, 41);
  expect(stage.arcs).toHaveLength(before.length);
  stage.arcs.forEach(([x, y], i) => {
    expect(x).toBeCloseTo(before[i][0], 5);
    expect(y + 41).toBeCloseTo(before[i][1], 5);
  });
});

it("поиск узла: Enter перебирает совпадения по кругу, счётчик называет место, без совпадений — «не найдено»", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  const found = () => target.querySelector(".find .found")!.textContent;
  const chosen = () => target.querySelector(".inspector h3")!.textContent;
  // Названия вида «Документ N: модуль»: двенадцать из них принадлежат модулю manual.
  await find("manual");
  expect(found()).toBe("1 из 12");
  const first = chosen();
  const input = target.querySelector<HTMLInputElement>('[aria-label="Найти узел графа"]')!;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
  expect(found()).toBe("2 из 12");
  expect(chosen()).not.toBe(first);
  await find("zzzz");
  expect(found()).toBe("не найдено");
});

it("Escape и нажатие мимо закрывают меню и легенду; «Анализ» берёт фокус и возвращает его", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  const press = (from: Element) => { from.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); flushSync(); };
  const menu = target.querySelector<HTMLButtonElement>(".analysis-menu")!;
  menu.click();
  await settle();
  expect(document.activeElement?.getAttribute("data-analysis")).toBe("context");
  press(document.activeElement!);
  expect(target.querySelector(".pop.menu")).toBeNull();
  expect(document.activeElement).toBe(menu);
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  flushSync();
  expect(target.querySelector(".pop.full")).toBeNull();
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  button("Легенда и шкала силы")!.click();
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Закрыть легенду");
  press(document.activeElement!);
  expect(target.querySelector(".legend")).toBeNull();
  expect(document.activeElement).toBe(target.querySelector(".pgw"));
});

it("возврат из списка на карту при открытой легенде оставляет фокус на кнопке вида", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  button("Легенда и шкала силы")!.click();
  await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Закрыть легенду");
  for (const name of ["Показать списком", "Показать карту"]) {
    const toggle = target.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    toggle.focus();
    toggle.click();
    await settle();
  }
  expect(target.querySelector(".legend")).not.toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Показать списком");
});

it("в списке настройки и «Анализ» открываются, а масштаб и «Вписать» выключены с причиной", async () => {
  component = mount(PhysicalGraph, { target });
  await settle();
  target.querySelector<HTMLButtonElement>('[aria-label="Показать списком"]')!.click();
  await settle();
  for (const name of ["Уменьшить масштаб", "Увеличить масштаб", "Вписать"]) {
    const control = target.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    expect(control.disabled).toBe(true);
    expect(control.title).toBe("Сначала вернитесь к карте");
  }
  target.querySelector<HTMLButtonElement>('[aria-label="Настройки графа"]')!.click();
  await settle();
  expect(target.querySelector(".pop.full")).not.toBeNull();
  target.querySelector<HTMLButtonElement>(".analysis-menu")!.click();
  await settle();
  expect(target.querySelector(".pop.menu")).not.toBeNull();
});

it("инспектор: сообщение стоит первым; у связи действия выше чисел, числа убраны в «Подробнее»", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  const inspector = () => target.querySelector<HTMLElement>(".inspector")!;
  [...inspector().querySelectorAll<HTMLButtonElement>(".actions button")].find((b) => b.textContent === "Закрепить")!.click();
  await settle();
  expect(inspector().firstElementChild?.textContent).toContain("Узел закреплён");
  inspector().querySelector<HTMLButtonElement>(".conns button")!.click();
  await settle();
  const details = inspector().querySelector("details.facts")!;
  expect(details.querySelector("summary")!.textContent).toBe("Подробнее");
  expect(details.querySelector('table[aria-label="Числа связи"]')).not.toBeNull();
  expect(inspector().querySelector(".actions")!.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("наложение поверх локального графа закрывает только себя, «Общий вид» остаётся один", async () => {
  app.activeDocument = "docs/features/doc-04.md";
  component = mount(PhysicalGraph, { target });
  await settle();
  await act("nearby");
  await act("path");
  await find("Документ 5:");
  expect([...target.querySelectorAll(".qbar button")].filter((b) => b.textContent === "Общий вид")).toHaveLength(1);
  button("Закрыть")!.click();
  await settle();
  expect(strip("Путь по карте")).toBeNull();
  expect(strip("Локальный граф")).not.toBeNull();
});
