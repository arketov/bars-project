import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ call: vi.fn(), treeRead: vi.fn().mockResolvedValue(null), inTauri: () => false }));
import { call } from "./api";
let app: typeof import("./app.svelte").app;
const invoke = vi.mocked(call);

beforeEach(async () => {
  vi.resetModules();
  app = (await import("./app.svelte")).app;
  app.current = null;
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  invoke.mockImplementation(async (method) => {
    if (method === "activity") return { running: null, queue: [], problems: [] };
    if (method === "operation_events") return { epoch: "test", cursor: 0, gap: false, active: [], completed: [] };
    if (method === "projects") return { projects: [] };
    if (method === "models_info") return { runtime: null, models_dir: "test", embed: [], rerank: [] };
    if (method === "tree") return { docs_root: "docs", documents: [] };
    return {};
  });
});
afterEach(() => { app.stop(); vi.useRealTimers(); vi.restoreAllMocks(); invoke.mockReset(); });

it("does not reload model files on ordinary idle ticks", async () => {
  await app.refresh(false); await app.refresh(false);
  expect(invoke.mock.calls.filter(([method]) => method === "models_info")).toHaveLength(0);
  app.view = "settings";
  await app.refresh(true);
  expect(invoke.mock.calls.filter(([method]) => method === "models_info")).toHaveLength(1);
});

it("document windows retain the main project and have no general poll", async () => {
  vi.useFakeTimers();
  localStorage.setItem("bars-project", "main-project");
  await app.bindDocumentWindow("document-project");
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockClear();
  app.start(); await app.refresh(true); await app.loadProjects();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(invoke.mock.calls.map(([method]) => method)).toEqual(["project_observe", "project_observe"]);
  expect(app.current).toBe("document-project");
  expect(localStorage.getItem("bars-project")).toBe("main-project");
});

it("hidden polling only reads notifications once per ten seconds", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  for (let i = 0; i < 11; i++) { await app.refresh(false); await vi.advanceTimersByTimeAsync(1000); }
  expect(invoke.mock.calls.map(([method]) => method)).toEqual(["activity", "operation_events", "activity", "operation_events"]);
});

it("the interval timer of a hidden window reads only notifications and showing it runs a full refresh", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  app.start(); await vi.advanceTimersByTimeAsync(0);
  invoke.mockClear();
  await vi.advanceTimersByTimeAsync(9_000);
  const methods = () => invoke.mock.calls.map(([method]) => method).filter(method => method !== "project_observe");
  expect(methods()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(methods()).toEqual(["activity", "operation_events"]);
  invoke.mockClear();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(methods()).toEqual(expect.arrayContaining(["activity", "operation_events", "projects"]));
});

it("a forced refresh received during a request runs immediately afterward", async () => {
  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const first = app.refresh(false);
  const forced = app.refresh(true);
  expect(invoke.mock.calls.filter(([method]) => method === "activity")).toHaveLength(1);
  finish({ running: null, queue: [], problems: [] });
  await first;
  await forced;
  expect(invoke.mock.calls.filter(([method]) => method === "activity")).toHaveLength(2);
});

it("manual check shows the checking state until the deferred refresh completes", async () => {
  let finish!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const tick = app.refresh(false);
  const check = app.recheck();
  await vi.waitFor(() => expect(app.checking).toBe(true));
  finish({ running: null, queue: [], problems: [] });
  await tick;
  await check;
  expect(app.checking).toBe(false);
  expect(invoke.mock.calls.filter(([method]) => method === "check_all")).toHaveLength(1);
  expect(invoke.mock.calls.filter(([method]) => method === "activity")).toHaveLength(2);
});

it("a second manual check is ignored while one is running", async () => {
  const first = app.recheck();
  await app.recheck();
  await first;
  expect(invoke.mock.calls.filter(([method]) => method === "check_all")).toHaveLength(1);
});

it("window observation follows project selection, releases while hidden and on stop", async () => {
  vi.useFakeTimers();
  await app.bindDocumentWindow("one");
  app.start();
  await vi.advanceTimersByTimeAsync(0);
  const initial = invoke.mock.calls.find(([method]) => method === "project_observe")![1]!;
  expect(initial.project).toBe("one");
  invoke.mockClear();
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await app.select("two");
  expect(invoke.mock.calls.some(([method, params]) => method === "project_observe" && params?.project === "two")).toBe(false);
  invoke.mockClear();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(invoke).toHaveBeenCalledWith("project_observe", { window: initial.window, project: null });
  app.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenLastCalledWith("project_observe", { window: initial.window, project: null });
});

it("heartbeat restores a host subscription lost during JS suspension without visibilitychange", async () => {
  vi.useFakeTimers();
  await app.bindDocumentWindow("one");
  const trees=()=>invoke.mock.calls.filter(([method])=>method==="tree").length;
  const before=trees();
  invoke.mockImplementation(async method=>{
    if(method==="project_observe")return {accepted:true,snapshot_observed:false};
    if(method==="tree")return {docs_root:"docs",documents:[]};
    return {};
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(trees()).toBeGreaterThan(before);
  expect(app.current).toBe("one");
});

it("native show restores the document snapshot before the next heartbeat without visibilitychange", async () => {
  vi.useFakeTimers();
  await app.bindDocumentWindow("one");
  app.windowVisibility(false);
  await vi.advanceTimersByTimeAsync(0);
  invoke.mockClear();
  app.windowVisibility(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke.mock.calls.some(([method]) => method === "tree")).toBe(true);
  expect(invoke.mock.calls.some(([method]) => method === "activity")).toBe(false);
  expect(app.current).toBe("one");
});

it("native hiding throttles notifications even when document.hidden stays false", async () => {
  vi.useFakeTimers();
  app.start();
  await vi.advanceTimersByTimeAsync(0);
  app.windowVisibility(false);
  await vi.advanceTimersByTimeAsync(1000);
  invoke.mockClear();
  await vi.advanceTimersByTimeAsync(9000);
  expect(invoke.mock.calls.some(([method]) => method === "activity")).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke.mock.calls.filter(([method]) => method === "activity")).toHaveLength(1);
  expect(invoke.mock.calls.some(([method]) => method === "tree")).toBe(false);
  expect(app.windowVisible).toBe(false);
});

const calls = (name: string) => invoke.mock.calls.filter(([method]) => method === name).length;
const project = { name: "p", path: "p", docs_root: "docs", state: "ready" as const, modules: [] };
const operation = (state: string, sequence: number, finished_at: string | null, docs_done: number) => ({
  id: 1, sequence, kind: "check", source: "explicit", project: "p", generation: 1, model: null, variant: null, reranker: false,
  state, started_at: "2026-12-26T10:00:00Z", finished_at, docs_done, docs_total: 2, percent: null, report: null, error: null, target_available: true,
});

it("the project list is read every 15th tick and at once after a finished operation or a queue change", async () => {
  let queue: unknown[] = [], completed: unknown[] = [];
  invoke.mockImplementation(async (method) => {
    if (method === "activity") return { running: null, queue, problems: [] };
    if (method === "operation_events") return { epoch: "test", cursor: completed.length, gap: false, active: [], completed };
    if (method === "projects") return { projects: [] };
    return {};
  });
  for (let i = 0; i < 14; i++) await app.refresh(false);
  expect(calls("projects")).toBe(0);
  await app.refresh(false);
  expect(calls("projects")).toBe(1);
  completed = [operation("success", 1, "2026-12-26T10:00:01Z", 2)];
  await app.refresh(false);
  expect(calls("projects")).toBe(2);
  completed = [];
  await app.refresh(false);
  expect(calls("projects")).toBe(2);
  queue = [{ project: "p", name: "p", kind: "check", priority: "explicit", files: 1 }];
  await app.refresh(false);
  expect(calls("projects")).toBe(3);
});

it("the topics counter is still read every 5th tick", async () => {
  app.current = "p"; app.projects = [project];
  const load = vi.spyOn(app.topics, "load").mockResolvedValue();
  for (let i = 0; i < 10; i++) await app.refresh(false);
  expect(load).toHaveBeenCalledTimes(2);
  expect(calls("projects")).toBe(0);
});

it("equal answers keep the shown activity, projects and notifications", async () => {
  let done = 0;
  invoke.mockImplementation(async (method) => {
    if (method === "activity") return { running: null, queue: [], problems: [] };
    if (method === "operation_events") return { epoch: "test", cursor: 0, gap: false, active: [operation("running", 0, null, done)], completed: [] };
    if (method === "projects") return { projects: [{ ...project }] };
    return {};
  });
  app.current = "p";
  await app.loadProjects();
  await app.refresh(false);
  const { activity, projects, notifications } = app;
  await app.refresh(false);
  await app.loadProjects();
  expect(app.activity).toBe(activity);
  expect(app.projects).toBe(projects);
  expect(app.notifications).toBe(notifications);
  done = 1;
  await app.refresh(false);
  expect(app.notifications).not.toBe(notifications);
});

it("an opened worktree reads its state once on opening, not on every tick", async () => {
  const worktree = { name: "w", path: "w", branch: null, locked: null, delta: { state: "ready" as const, documents: 0, pending: 0 } };
  invoke.mockImplementation(async (method) => {
    if (method === "activity") return { running: null, queue: [], problems: [] };
    if (method === "operation_events") return { epoch: "test", cursor: 0, gap: false, active: [], completed: [] };
    if (method === "tree") return { docs_root: "docs", documents: [] };
    if (method === "status") return { worktrees: [{ ...worktree }] };
    return {};
  });
  app.current = "p"; app.projects = [project]; app.worktrees = [worktree];
  const shown = app.worktrees;
  await app.openWorktree("w");
  expect(calls("status")).toBe(1);
  expect(calls("tree")).toBe(1);
  expect(app.worktrees).toBe(shown);
  await app.refresh(false); await app.refresh(false);
  expect(calls("status")).toBe(1);
});
