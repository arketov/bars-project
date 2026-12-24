import { afterEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Sidebar from "./Sidebar.svelte";
import TreeRow from "./TreeRow.svelte";
import WorkspaceDocument from "./WorkspaceDocument.svelte";
import { app } from "./app.svelte";
import { editors } from "./editors.svelte";
import { documentRead } from "./api";
import { buildTree } from "./tree";
import type { DocumentReference } from "./app.svelte";

vi.mock("./api", async original => ({
  ...(await original<typeof import("./api")>()), inTauri: () => false,
  call: vi.fn(() => new Promise(() => {})), documentRead: vi.fn(), documentWrite: vi.fn(),
}));

let component: ReturnType<typeof mount> | undefined;
const text = "# Документ\nПервая строка";
const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 0, last_line: 0 };
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flushSync(); };
const open = async () => {
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/hints", hit: reference, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle();
};
const close = async () => {
  if (component) await unmount(component);
  component = undefined;
  const buffer = editors.get("C:/hints", "docs/a.md"); if (buffer) editors.discard(buffer);
  document.body.replaceChildren();
};

afterEach(async () => {
  await close();
  localStorage.removeItem("bars-editor-outline");
  app.projects = []; app.projectsLoaded = false; app.workerDown = null; app.current = null;
});

it("до списка проектов: «Загрузка…», без связи — «Нет связи с воркером», добавить нельзя", () => {
  app.projects = []; app.projectsLoaded = false; app.workerDown = null; app.current = null;
  component = mount(Sidebar, { target: document.body }); flushSync();
  expect(document.body.textContent).toContain("Загрузка…");
  expect(document.body.textContent).not.toContain("Нет проектов");
  app.workerDown = "нет связи"; flushSync();
  expect(document.body.textContent).toContain("Нет связи с воркером");
  expect(document.querySelector(".ladd")).toBeNull();
  app.workerDown = null; app.projectsLoaded = true; flushSync();
  expect(document.body.textContent).toContain("Нет проектов");
  expect(document.querySelector(".ladd")).not.toBeNull();
});

it.each([[1, "1 фрагмент"], [3, "3 фрагмента"], [11, "11 фрагментов"]])("число %i у узла дерева подписано", (chunks, label) => {
  const [node] = buildTree([{ path: "docs/a.md", module: ".", title: "A", chunks }], "docs");
  component = mount(TreeRow, { target: document.body, props: { node } }); flushSync();
  const count = document.querySelector(".ct")!;
  expect(count.getAttribute("title")).toBe(label);
  expect(count.getAttribute("aria-label")).toBe(label);
});

it("скрытая структура остаётся скрытой в следующем документе", async () => {
  await open();
  document.querySelector<HTMLButtonElement>('[aria-label="Скрыть структуру"]')!.click(); flushSync();
  expect(localStorage.getItem("bars-editor-outline")).toBe("0");
  await close();
  await open();
  expect(document.querySelector(".outline")).toBeNull();
});

it("Ctrl+F в рендере показывает исходный текст и открывает поиск, Escape закрывает его", async () => {
  await open();
  document.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click(); await settle();
  expect(document.querySelector(".cm-editor")).toBeNull();
  const event = new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true });
  document.querySelector(".document")!.dispatchEvent(event); await settle(); await settle();
  expect(event.defaultPrevented).toBe(true);
  const field = document.querySelector<HTMLInputElement>(".cm-search [name=search]")!;
  expect(field.placeholder).toBe("Найти в документе");
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
  await settle();
  expect(document.querySelector(".cm-search")).toBeNull();
});
