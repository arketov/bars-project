import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app } from "./app.svelte";
import { call } from "./api";
import { BarsError, type SearchOutput } from "./types";

vi.mock("./api", () => ({ call: vi.fn(), joinPath: vi.fn(), openPath: vi.fn(), pickFolder: vi.fn(), inTauri: () => false }));
const invoke = vi.mocked(call);
const project = { name: "П", path: "C:/проект", docs_root: "docs", state: "ready" as const, modules: [] };
const found: SearchOutput = {
  results: [], applied: { results: 5, candidates: 30, rerank_candidates: 15, min_score: 0.1, score_kind: "rerank", clamped: false },
  indexing: false, pending: 0,
};
let answer: (value: unknown) => void;
let loading: string[] | undefined;
let fail: (reason: unknown) => void;
const modelLoading = (percent: number) => new BarsError("модель загружается", "model_loading", -32603, { percent });
const searches = () => invoke.mock.calls.filter(([method]) => method === "search").length;
const asked = () => invoke.mock.calls.filter(([method]) => method === "activity").length;

beforeEach(() => {
  vi.useFakeTimers();
  app.projects = [project]; app.current = project.path; app.tree = []; app.selected = new Set(); app.count = null; app.query = "вопрос";
  loading = undefined;
  invoke.mockImplementation((method) => method === "search"
    ? new Promise((done, reject) => { answer = done; fail = reject; })
    : Promise.resolve(method === "activity" ? { paused: false, running: null, queue: [], problems: [], models_loading: loading } : {}));
});

afterEach(() => {
  app.cancelSearch();
  app.results = null; app.searchCancelled = false; app.query = ""; app.projects = []; app.current = null;
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("долгий поиск без загрузки модели: считает секунды, баннера нет", async () => {
  const pending = app.search();
  await vi.advanceTimersByTimeAsync(2000);
  expect(app.searchSeconds).toBe(2);
  expect(asked()).toBe(0);
  await vi.advanceTimersByTimeAsync(2000);
  expect(asked()).toBe(2);
  expect(app.waitingModel).toBe(false);
  answer(found); await pending;
  expect(app.searchSeconds).toBe(0);
  await vi.advanceTimersByTimeAsync(5000);
  expect(asked()).toBe(2);
});

it("баннер модели держится, пока activity называет грузящиеся модели", async () => {
  loading = ["BAAI/bge-m3"];
  const pending = app.search();
  await vi.advanceTimersByTimeAsync(2500);
  expect(app.waitingModel).toBe(true);
  loading = [];
  await vi.advanceTimersByTimeAsync(1000);
  expect(app.waitingModel).toBe(false);
  expect(app.waitedModel).toBe(true);
  answer(found); await pending;
  expect(app.waitedModel).toBe(false);
});

it("поиск по словам о модели не спрашивает", async () => {
  const pending = app.search({ wordsOnly: true });
  await vi.advanceTimersByTimeAsync(5000);
  expect(asked()).toBe(0);
  answer(found); await pending;
});

it("«Отменить»: окно перестаёт ждать, поздний ответ не показывается, таймеры сняты", async () => {
  const pending = app.search();
  await vi.advanceTimersByTimeAsync(3000);
  app.cancelSearch();
  expect(app.searching).toBe(false);
  expect(app.searchCancelled).toBe(true);
  answer(found); await pending;
  expect(app.results).toBeNull();
  expect(app.searching).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("«Отменить» и новый поиск взамен идущего прерывают расчёт воркера", async () => {
  const sent = (method: string) => invoke.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
  const ids = () => sent("search").map((params) => (params?._window as { request_id: string }).request_id);
  const first = app.search();
  await vi.advanceTimersByTimeAsync(10);
  const answerFirst = answer;
  const second = app.search();
  await vi.advanceTimersByTimeAsync(10);
  expect(sent("search_cancel")).toEqual([{ request_id: ids()[0] }]);
  app.cancelSearch();
  expect(sent("search_cancel")).toEqual([{ request_id: ids()[0] }, { request_id: ids()[1] }]);
  answerFirst(found); answer(found); await first; await second;
  expect(app.results).toBeNull();
});

it("после ответа отменять нечего", async () => {
  const pending = app.search();
  await vi.advanceTimersByTimeAsync(10);
  answer(found); await pending;
  app.cancelSearch();
  void app.search();
  await vi.advanceTimersByTimeAsync(10);
  expect(invoke.mock.calls.filter(([method]) => method === "search_cancel")).toEqual([]);
});

it("автоповтор при model_loading не снимает сообщение и не заводит счётчик", async () => {
  const first = app.search();
  fail(modelLoading(10)); await first;
  await vi.advanceTimersByTimeAsync(2000);
  expect(searches()).toBe(2);
  expect(app.searching).toBe(false);
  expect(app.searchError?.data?.percent).toBe(10);
  await vi.advanceTimersByTimeAsync(3000);
  expect(app.searchSeconds).toBe(0);
  expect(searches()).toBe(2);
  fail(modelLoading(60)); await vi.advanceTimersByTimeAsync(0);
  expect(app.searchError?.data?.percent).toBe(60);
  await vi.advanceTimersByTimeAsync(2000);
  answer(found); await vi.advanceTimersByTimeAsync(0);
  expect(app.searchError).toBeNull();
  expect(app.results).toEqual(found);
});

it("«Отменить» между повторами и во время повтора: повторов больше нет", async () => {
  const first = app.search();
  fail(modelLoading(10)); await first;
  app.cancelSearch();
  expect(app.searchError).toBeNull();
  expect(app.searchCancelled).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(searches()).toBe(1);
  const second = app.search();
  fail(modelLoading(20)); await second;
  await vi.advanceTimersByTimeAsync(2000);
  app.cancelSearch();
  answer(found); await vi.advanceTimersByTimeAsync(5000);
  expect(searches()).toBe(3);
  expect(app.results).toBeNull();
  expect(app.searchCancelled).toBe(true);
  expect(invoke.mock.calls.filter(([method]) => method === "search_cancel")).toHaveLength(1);
});

it("новый поиск снимает прежний повтор, правка поля его не обрывает, смена проекта обрывает", async () => {
  const first = app.search();
  fail(modelLoading(10)); await first;
  await vi.advanceTimersByTimeAsync(1000);
  const second = app.search();
  fail(modelLoading(20)); await second;
  await vi.advanceTimersByTimeAsync(1500);
  expect(searches()).toBe(2);
  app.query = "другой";
  await vi.advanceTimersByTimeAsync(500);
  expect(searches()).toBe(3);
  expect(invoke.mock.calls.filter(([method]) => method === "search").at(-1)?.[1]).toMatchObject({ query: "вопрос" });
  fail(modelLoading(30)); await vi.advanceTimersByTimeAsync(0);
  await app.select(null);
  await vi.advanceTimersByTimeAsync(5000);
  expect(searches()).toBe(3);
  expect(app.searchError).toBeNull();
});

it("смена проекта снимает таймеры поиска и отметку отмены", async () => {
  void app.search();
  await vi.advanceTimersByTimeAsync(1000);
  await app.select(null);
  expect(app.searching).toBe(false);
  expect(app.searchCancelled).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(asked()).toBe(0);
});
