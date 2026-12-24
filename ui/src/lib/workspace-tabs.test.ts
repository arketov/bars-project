// Шаг 3.3.5: меню вкладки документа в настоящем Dockview — закрытие других и вкладок справа.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Workspace from "./Workspace.svelte";
import ContextMenu from "./ContextMenu.svelte";
import { app } from "./app.svelte";
import { call } from "./api";
import { keybindings } from "./keybindings.svelte";
import { tabHost } from "./workspace-tabs";
import { documentAction } from "./api";
import { editors } from "./editors.svelte";
import { unsavedPrompt } from "./unsaved.svelte";
import { viewKey } from "./view-key";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), call: vi.fn(), documentAction: vi.fn(async () => ""), copyText: vi.fn() }));
const project = { path: "C:/А", name: "А", docs_root: "docs", state: "ready" as const, modules: [{ name: "manual", documents: 1 }] };
const hit = (path: string) => ({ path, title: path, first_line: 3, last_line: 4 });
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flushSync(); };
const components: ReturnType<typeof mount>[] = [];
const documents = () => [...document.querySelectorAll<HTMLElement>('[role="tab"] [data-workspace-panel^="document:"]')].map(tab => tab.dataset.documentPath);
const items = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
const name = (item: Element) => item.querySelector("span")!.childNodes[0].textContent;

beforeEach(async () => {
  keybindings.active = {}; keybindings.recording = false;
  localStorage.clear(); vi.mocked(call).mockReset();
  vi.mocked(call).mockImplementation(() => new Promise(() => {}));
  app.projects = [project]; app.current = project.path; app.view = "main"; app.viewer = null; app.tree = [];
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  components.push(mount(Workspace, { target: document.body }));
  const menu = document.createElement("div"); document.body.append(menu);
  components.push(mount(ContextMenu, { target: menu })); flushSync(); await settle();
  for (const path of ["docs/a.md", "docs/b.md", "docs/c.md"]) { app.viewer = { hit: hit(path), title: path, text: "# " + path, missing: false }; flushSync(); await settle(); }
});
afterEach(async () => {
  unsavedPrompt.pending?.resolve("cancel");
  for (const key of [project.path, viewKey(project.path, "quorum")]) { const buffer = editors.get(key, "docs/a.md"); if (buffer) editors.discard(buffer); }
  for (const component of components.splice(0)) await unmount(component);
  app.viewer = null; app.current = null; app.projects = []; document.body.innerHTML = "";
});

async function menuOf(path: string) {
  const tab = document.querySelector<HTMLElement>(`[data-workspace-panel^="document:"][data-document-path="${path}"]`)!;
  tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })); await settle();
}

it("меню вкладки: группа вкладки сверху, состояние берётся из группы Dockview", async () => {
  expect(documents()).toEqual(["docs/a.md", "docs/b.md", "docs/c.md"]);
  await menuOf("docs/b.md");
  expect(items().map(name).slice(0, 4)).toEqual(["Закрыть", "Закрыть другие", "Закрыть справа", "Переместить вкладку…"]);
  expect(items().find(item => name(item) === "Закрыть справа")!.getAttribute("aria-disabled")).toBeNull();
  expect(items().map(name)).not.toContain("Открыть");
  expect(tabHost()!.state(tabHost()!.panelAt(document.querySelector<HTMLElement>('[data-document-path="docs/c.md"]')!)!)).toMatchObject({ others: 2, right: 0 });
});

it("«Закрыть справа» закрывает только вкладки справа, «Закрыть другие» — все остальные в группе", async () => {
  await menuOf("docs/b.md");
  items().find(item => name(item) === "Закрыть справа")!.click(); await settle(); await settle();
  expect(documents()).toEqual(["docs/a.md", "docs/b.md"]);
  await menuOf("docs/a.md");
  items().find(item => name(item) === "Закрыть другие")!.click(); await settle(); await settle();
  expect(documents()).toEqual(["docs/a.md"]);
  await menuOf("docs/a.md");
  for (const text of ["Закрыть другие", "Закрыть справа"]) expect(items().find(item => name(item) === text)!.getAttribute("aria-disabled")).toBe("true");
});

it("«Закрыть» на неактивной вкладке закрывает именно её", async () => {
  await menuOf("docs/a.md");
  items().find(item => name(item) === "Закрыть")!.click(); await settle(); await settle();
  expect(documents()).toEqual(["docs/b.md", "docs/c.md"]);
});

it("шапка и тело документа определяют свою вкладку, а не активную", async () => {
  const host = tabHost()!;
  for (const path of ["docs/a.md", "docs/b.md", "docs/c.md"]) {
    const section = document.querySelector<HTMLElement>(`section.document[data-document-path="${path}"]`)!;
    expect(host.panelAt(section.querySelector("header")!)).toBe(`document:${path}`);
    expect(host.panelAt(section.querySelector(".body")!)).toBe(`document:${path}`);
  }
});

it("меню шапки неактивного документа закрывает его вкладку", async () => {
  const header = document.querySelector<HTMLElement>('section.document[data-document-path="docs/a.md"] header')!;
  header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })); await settle();
  expect(items().map(name).slice(0, 4)).toEqual(["Закрыть", "Закрыть другие", "Закрыть справа", "Переместить вкладку…"]);
  items().find(item => name(item) === "Закрыть")!.click(); await settle(); await settle();
  expect(documents()).toEqual(["docs/b.md", "docs/c.md"]);
});

/** Открывает копию `docs/a.md` из worktree рядом с документом основного checkout. */
async function openCopy() {
  app.viewer = { hit: { ...hit("docs/a.md"), wt: "quorum" }, title: "docs/a.md", text: "# копия", missing: false }; flushSync(); await settle();
  const tab = document.querySelector<HTMLElement>('[role="tab"] [data-worktree="quorum"]')!;
  const section = document.querySelector<HTMLElement>('[data-testid="worktree-tag"]')!.closest<HTMLElement>("section.document")!;
  return { tab, section };
}
async function rightClick(element: Element) {
  element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })); await settle();
}
function conflict(key: string) {
  const buffer = editors.get(key, "docs/a.md")!;
  buffer.edit("# правка"); buffer.status = "conflict"; flushSync();
  return buffer;
}
const closeByMenu = async (element: Element) => {
  await rightClick(element);
  items().find(item => name(item) === "Закрыть")!.click(); await settle(); await settle();
};

it("закрытие вкладки worktree не спрашивает про правки документа основного checkout", async () => {
  const { tab } = await openCopy();
  const main = conflict(project.path);
  const get = vi.spyOn(editors, "get");
  await closeByMenu(tab);
  expect(get).toHaveBeenCalledWith(viewKey(project.path, "quorum"), "docs/a.md");
  get.mockRestore();
  expect(unsavedPrompt.pending).toBeNull();
  expect(editors.get(project.path, "docs/a.md")).toBe(main);
  expect(main.dirty).toBe(true);
  expect(document.querySelector('[data-worktree="quorum"]')).toBeNull();
  expect(documents()).toEqual(["docs/a.md", "docs/b.md", "docs/c.md"]);
});

it("правки копии worktree при закрытии её вкладки спрашиваются", async () => {
  const { tab } = await openCopy();
  const copy = conflict(viewKey(project.path, "quorum"));
  await closeByMenu(tab);
  expect(unsavedPrompt.pending?.items).toEqual([copy]);
});

it("вкладка, шапка и редактор копии worktree не дают команд файла", async () => {
  const { tab, section } = await openCopy();
  await rightClick(tab);
  expect(items().map(name)).toEqual(["Закрыть", "Закрыть другие", "Закрыть справа", "Переместить вкладку…"]);
  await rightClick(section.querySelector("header")!);
  expect(items()).toHaveLength(0);
  await rightClick(section.querySelector(".body")!);
  const labels = items().map(name);
  expect(labels).toContain("Вставить");
  for (const text of ["Документ", "Удалить…", "Переименовать…", "Открыть в …"]) expect(labels).not.toContain(text);
});

it("клавиша команды файла в копии worktree не действует на документ основного checkout", async () => {
  const { section } = await openCopy();
  vi.mocked(documentAction).mockClear();
  keybindings.active = { "target.copyPath": { code: "F9", modifiers: [] } };
  const press = async (element: HTMLElement) => {
    element.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F9", code: "F9", bubbles: true, cancelable: true })); await settle();
  };
  await press(section);
  expect(documentAction).not.toHaveBeenCalled();
  await press([...document.querySelectorAll<HTMLElement>('section.document[data-document-path="docs/a.md"]')].find(item => item !== section)!);
  expect(documentAction).toHaveBeenCalledWith(project.path, "docs/a.md", "path");
});

it("длинная пометка worktree во вкладке несёт полное имя подсказкой", async () => {
  const wt = "feature-search-worktree-support";
  app.viewer = { hit: { ...hit("docs/a.md"), wt }, title: "docs/a.md", text: "# копия", missing: false }; flushSync(); await settle();
  expect(document.querySelector<HTMLElement>('[role="tab"] .tab-wt')!.title).toBe(`worktree · ${wt}`);
});
