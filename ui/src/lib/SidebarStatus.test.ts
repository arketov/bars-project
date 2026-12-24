import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Sidebar from "./Sidebar.svelte";
import SidebarStatus from "./SidebarStatus.svelte";
import { app } from "./app.svelte";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), call: vi.fn(() => new Promise(() => {})), inTauri: () => false }));

const project = { path: "C:/p", name: "Проект", docs_root: "docs", state: "indexing" as const, modules: [] };
const running = { project: project.path, name: project.name, kind: "check" as const, priority: "explicit" as const, docs_done: 2, docs_total: 10, chunks_done: 3, chunks_per_second: 1, elapsed_seconds: 2, current_file: null, embed_device: "cpu" as const, attempt: 0 };
const components: ReturnType<typeof mount>[] = [];
const line = () => document.querySelector(".statusbar .line1")!.textContent;
const dots = () => [...document.querySelectorAll(".dot")];

beforeEach(() => {
  app.projects = [project]; app.current = project.path; app.tree = []; app.workerDown = null;
  app.status = { updated_at: "2026-10-20T10:00:00Z" } as typeof app.status;
  app.activity = { paused: false, running, queue: [], problems: [] };
  components.push(mount(SidebarStatus, { target: document.body }), mount(Sidebar, { target: document.body })); flushSync();
});
afterEach(async () => {
  for (const component of components.splice(0)) await unmount(component);
  document.body.replaceChildren(); app.current = null; app.projects = []; app.activity = null; app.status = null; app.workerDown = null;
});

it("без связи с воркером ни строка, ни точки не показывают «актуален» или идущую индексацию", () => {
  expect(line()).toBe("Индексация");
  app.workerDown = "нет связи с воркером"; flushSync();
  expect(line()).toBe("Нет связи с воркером");
  expect(dots().length).toBeGreaterThan(1);
  for (const dot of dots()) {
    expect(dot.classList.contains("ok")).toBe(false);
    expect(dot.classList.contains("busy")).toBe(false);
  }
});

it("на паузе строка называет паузу, а точки не пульсируют", () => {
  app.activity = { paused: true, running, queue: [], problems: [] }; flushSync();
  expect(line()).toBe("Индексация на паузе");
  expect(dots().length).toBeGreaterThan(1);
  for (const dot of dots()) expect(dot.classList.contains("still")).toBe(true);
});

it("на паузе готовый проект с заданием в очереди не выглядит актуальным", () => {
  app.projects = [{ ...project, state: "ready" }];
  app.activity = { paused: true, running: null, queue: [{ project: project.path, name: project.name, kind: "check", priority: "explicit", files: 0 }], problems: [] }; flushSync();
  expect(line()).toBe("Индексация на паузе");
  const dot = document.querySelector("button.proj .dot")!;
  expect(dot.classList.contains("busy")).toBe(true);
  expect(dot.classList.contains("still")).toBe(true);
  expect(dot.classList.contains("ok")).toBe(false);
});
