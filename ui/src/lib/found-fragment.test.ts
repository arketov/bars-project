import { afterEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { EditorView } from "@codemirror/view";
import { undo, undoDepth } from "@codemirror/commands";
import Editor from "./Editor.svelte";
import WorkspaceDocument from "./WorkspaceDocument.svelte";
import { editors } from "./editors.svelte";
import { documentRead, documentWrite } from "./api";
import type { DocumentReference, ViewedDocument } from "./app.svelte";

vi.mock("./api", async original => ({
  ...(await original<typeof import("./api")>()), inTauri: () => false,
  call: vi.fn(() => new Promise(() => {})), documentRead: vi.fn(), documentWrite: vi.fn(),
}));
let component: ReturnType<typeof mount>;
const text = "# Документ\nПервая строка\nВторая строка\nКонец";
const hits = new SvelteMap<string, { first: number; last: number; column?: number; length?: number } | null>();
const view = () => EditorView.findFromDOM(document.querySelector(".cm-editor")!)!;
const label = () => document.querySelector(".cm-found-label")?.textContent;
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flushSync(); };
afterEach(async () => {
  if (component) await unmount(component);
  const buffer = editors.get("C:/fragment", "docs/a.md"); if (buffer) editors.discard(buffer);
  document.body.replaceChildren(); hits.clear();
});

it("диапазон и повторный переход меняют декорацию, текст и история остаются чистыми", () => {
  const input = vi.fn(); hits.set("hit", { first: 2, last: 3 });
  component = mount(Editor, { target: document.body, props: { text, get hit() { return hits.get("hit"); }, oninput: input } }); flushSync();
  expect(label()).toBe("строки 2–3 · найдено");
  expect(document.querySelectorAll(".cm-found-line")).toHaveLength(2);
  expect(view().state.doc.toString()).toBe(text); expect(undoDepth(view().state)).toBe(0); expect(input).not.toHaveBeenCalled();
  hits.set("hit", { first: 4, last: 4 }); flushSync();
  expect(label()).toBe("строка 4 · найдено"); expect(document.querySelectorAll(".cm-found-line")).toHaveLength(1);
  hits.set("hit", null); flushSync(); expect(label()).toBeUndefined();
});

it.each([0, 4])("точное вхождение длиной %i сохраняет подпись, символы и снимается первой правкой", length => {
  hits.set("hit", { first: 2, last: 2, column: 2, length });
  component = mount(Editor, { target: document.body, props: { text, get hit() { return hits.get("hit"); }, oninput: vi.fn() } }); flushSync();
  expect(label()).toBe("строка 2 · найдено");
  expect(document.querySelector(".cm-hit")?.textContent).toBe(length ? "ерва" : "Первая строка");
  view().dispatch({ changes: { from: view().state.doc.length, insert: "!" }, userEvent: "input.type" }); flushSync();
  expect(label()).toBeUndefined(); expect(document.querySelector(".cm-hit")).toBeNull();
  expect(undo(view())).toBe(true); flushSync(); expect(label()).toBeUndefined();
});

it.each([false, true])("смена режима после правки/отмены не возвращает подпись, замена тем же текстом: %s", async sameText => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 3, fromSearch: true };
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", hit: reference, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle();
  const toggle = () => document.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click();
  expect(label()).toBe("строки 2–3 · найдено");
  toggle(); await settle(); expect(document.querySelector("#hit")).not.toBeNull();
  toggle(); await settle(); expect(label()).toBe("строки 2–3 · найдено");
  view().dispatch({ changes: sameText ? { from: 0, to: 1, insert: "#" } : { from: view().state.doc.length, insert: "!" }, userEvent: "input.type" }); flushSync();
  expect(label()).toBeUndefined(); undo(view()); flushSync();
  toggle(); await settle(); expect(document.querySelector("#hit")).toBeNull();
  toggle(); await settle(); expect(label()).toBeUndefined();
});

it("внешний текст снимает подпись, новый переход назначает новый диапазон", async () => {
  const references = new SvelteMap<string, DocumentReference>();
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 3 };
  references.set("hit", reference);
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", get hit() { return references.get("hit")!; }, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle(); expect(label()).toBe("строки 2–3 · найдено");
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text: text + " с диска", revision: "r2", eol: "lf", bom: false, size: text.length + 8, read_only: null });
  await editors.get("C:/fragment", "docs/a.md")!.load(); flushSync(); expect(label()).toBeUndefined();
  const toggle = document.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!;
  toggle.click(); await settle(); expect(document.querySelector("#hit")).toBeNull();
  toggle.click(); await settle(); expect(label()).toBeUndefined();
  references.set("hit", { ...reference, first_line: 4, last_line: 4 }); flushSync(); await settle();
  expect(label()).toBe("строка 4 · найдено");
});

it("после первой правки на месте подписи остаётся пустое место, новый переход его заменяет", () => {
  hits.set("hit", { first: 2, last: 3 });
  component = mount(Editor, { target: document.body, props: { text, get hit() { return hits.get("hit"); }, oninput: vi.fn() } }); flushSync();
  const gap = () => document.querySelector(".cm-found-gap");
  view().dispatch({ changes: { from: view().state.doc.length, insert: "!" }, userEvent: "input.type" }); flushSync();
  hits.set("hit", null); flushSync();
  expect(label()).toBeUndefined();
  expect(gap()?.getAttribute("aria-hidden")).toBe("true");
  expect(gap()?.nextElementSibling?.textContent).toBe("Первая строка");
  hits.set("hit", { first: 4, last: 4 }); flushSync();
  expect(gap()).toBeNull(); expect(label()).toBe("строка 4 · найдено");
});

it("чтение того же текста с диска не снимает найденный отрывок", () => {
  hits.set("hit", { first: 2, last: 3 });
  const versions = new SvelteMap<string, number>([["version", 0]]);
  component = mount(Editor, { target: document.body, props: { text, get hit() { return hits.get("hit"); }, get historyVersion() { return versions.get("version"); }, oninput: vi.fn() } }); flushSync();
  const before = label();
  versions.set("version", 1); flushSync();
  expect(before).toBeDefined(); expect(label()).toBe(before);
});

it("переключение «исходник / рендер» переносит первую видимую строку в обе стороны", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 2 };
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", hit: reference, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle();
  const toggle = () => document.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click();
  const body = document.querySelector<HTMLElement>(".body")!;
  Object.defineProperty(body, "scrollTop", { value: 0, writable: true });
  // Вёрстки в jsdom нет: блок со строки N стоит на высоте N·100 и занимает 100.
  const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const line = Number((this as HTMLElement).dataset?.line ?? 0);
    const top = line ? line * 100 - body.scrollTop : 0, height = line ? 100 : 0;
    return { top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
  });
  const third = text.indexOf("Вторая");
  const block = vi.spyOn(view(), "lineBlockAtHeight").mockReturnValue({ from: third } as ReturnType<EditorView["lineBlockAtHeight"]>);
  try {
    toggle(); block.mockRestore(); await settle();
    // Строка 3 — вторая из трёх строк абзаца, начатого на строке 2.
    expect(body.scrollTop).toBeCloseTo(200 + 100 / 3);
    toggle(); await settle();
    expect(view().state.selection.main.head).toBe(third);
  } finally { rects.mockRestore(); }
});

it("переход к строке подсвечивает её до таймера или правки, повторный переносит подсветку", () => {
  vi.useFakeTimers();
  try {
    component = mount(Editor, { target: document.body, props: { text, oninput: vi.fn() } }); flushSync();
    const editor = component as unknown as { jumpToLine(line: number): void };
    const jumped = () => [...document.querySelectorAll(".cm-jump")].map(line => line.textContent);
    editor.jumpToLine(2); expect(jumped()).toEqual(["Первая строка"]);
    vi.advanceTimersByTime(800);
    editor.jumpToLine(3); expect(jumped()).toEqual(["Вторая строка"]);
    vi.advanceTimersByTime(800); expect(jumped()).toEqual(["Вторая строка"]);
    vi.advanceTimersByTime(400); expect(jumped()).toEqual([]);
    editor.jumpToLine(2);
    view().dispatch({ changes: { from: view().state.doc.length, insert: "!" }, userEvent: "input.type" });
    expect(jumped()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("переход из структуры в режиме рендера открывает исходник и подсвечивает заголовок, а не найденный отрывок", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 3 };
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", hit: reference, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click(); await settle();
  document.querySelector<HTMLButtonElement>('[title="Показать структуру"]')?.click(); flushSync();
  document.querySelector<HTMLButtonElement>('[data-menu-kind="heading"]')!.click(); await settle();
  expect(document.querySelector(".cm-jump")?.textContent).toBe("# Документ");
  expect(view().state.selection.main.head).toBe(0);
});

it("обрезанные название и путь в шапке документа читаются по подсказке", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 2 };
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", hit: reference, initial: { hit: reference, title: "Документ", text, missing: false } } });
  flushSync(); await settle(); await settle();
  const title = document.querySelector<HTMLElement>("header b")!;
  expect(title.title).toBe(title.textContent);
  expect(document.querySelector<HTMLElement>("header small")!.title).toBe("docs/a.md");
});

/** Монтирует документ так, как окно: ссылка меняется, а `initial` есть только при открытии. */
async function mounted(reference: DocumentReference, opened: DocumentReference = reference) {
  const hit = new SvelteMap<string, DocumentReference>([["hit", reference]]);
  const initial = new SvelteMap<string, ViewedDocument | undefined>([["initial", { hit: opened, title: "Документ", text, missing: false }]]);
  vi.mocked(documentRead).mockResolvedValue({ status: "ok", text, revision: "r1", eol: "lf", bom: false, size: text.length, read_only: null });
  vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", get hit() { return hit.get("hit")!; }, get initial() { return initial.get("initial"); } } });
  flushSync(); await settle(); await settle();
  return {
    /** Переименование и перенос: у ссылки меняется путь, открытия нет. */
    async move(next: DocumentReference) { initial.set("initial", undefined); hit.set("hit", next); flushSync(); await settle(); await settle(); },
    /** Новый переход к тому же документу. */
    async open(next: DocumentReference) { initial.set("initial", { hit: next, title: "Документ", text, missing: false }); hit.set("hit", next); flushSync(); await settle(); },
  };
}

it("переименование открытого документа оставляет редактор, буфер, отмену и не повторяет переход к отрывку", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 2, last_line: 3 };
  const panel = await mounted(reference);
  const node = document.querySelector(".cm-editor")!, editor = view(), buffer = editors.get("C:/fragment", "docs/a.md")!;
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: "!" }, selection: { anchor: editor.state.doc.length + 1 }, userEvent: "input.type" }); flushSync();
  await buffer.save(); flushSync();
  editors.movePaths("C:/fragment", "docs/a.md", "docs/b.md");
  await panel.move({ ...reference, path: "docs/b.md" });
  try {
    expect(document.querySelector(".cm-editor")).toBe(node);
    expect(editors.get("C:/fragment", "docs/b.md")).toBe(buffer);
    expect(buffer.views).toBe(1);
    expect(editors.get("C:/fragment", "docs/a.md")).toBeUndefined();
    expect(editor.state.selection.main.head).toBe(text.length + 1);
    expect(label()).toBeUndefined();
    expect(undo(editor)).toBe(true); flushSync();
    expect(buffer.text).toBe(text);
    await buffer.save();
    expect(vi.mocked(documentWrite).mock.calls.at(-1)?.slice(0, 3)).toEqual(["C:/fragment", "docs/b.md", text]);
    // Обратное переименование в прежнее имя — тоже перенос, а не новое открытие.
    editors.movePaths("C:/fragment", "docs/b.md", "docs/a.md");
    await panel.move(reference);
    expect(document.querySelector(".cm-editor")).toBe(node);
    editors.movePaths("C:/fragment", "docs/a.md", "docs/b.md");
    await panel.move({ ...reference, path: "docs/b.md" });
    expect(document.querySelector(".cm-editor")).toBe(node);
    expect(buffer.views).toBe(1);
    // Новый переход по новому пути снова назначает отрывок.
    await panel.open({ ...reference, path: "docs/b.md", first_line: 4, last_line: 4 });
    expect(label()).toBe("строка 4 · найдено");
  } finally { editors.discard(buffer); }
});

it("только что созданный документ получает фокус в редакторе, обычное открытие — нет", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 0, last_line: 0 };
  await mounted(reference);
  expect(document.activeElement?.closest(".cm-content")).toBeFalsy();
  // Размонтирование само убирает чистый буфер.
  await unmount(component);
  document.body.replaceChildren();
  await mounted(reference, { ...reference, focusEditor: true });
  expect(document.activeElement).toBe(document.querySelector(".cm-content"));
});

it("после «Создать файл» фокус переходит в редактор нового документа", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 0, last_line: 0 };
  component = mount(WorkspaceDocument, { target: document.body, props: { project: "C:/fragment", hit: reference, initial: { hit: reference, title: "Документ", text: "", missing: true } } });
  flushSync(); await settle();
  [...document.querySelectorAll("button")].find(button => button.textContent === "Создать файл")!.click();
  flushSync(); await settle(); await settle();
  expect(document.activeElement).toBe(document.querySelector(".cm-content"));
});

it("структура и кнопка «☷» лежат в области текста, плашка конфликта — над ней", async () => {
  localStorage.removeItem("bars-editor-outline");
  await mounted({ path: "docs/a.md", title: "Документ", first_line: 0, last_line: 0 });
  editors.get("C:/fragment", "docs/a.md")!.status = "conflict"; flushSync();
  const banner = document.querySelector(".banner")!;
  expect(banner.closest(".editor-area")).toBeNull();
  expect(document.querySelector(".outline")!.closest(".editor-area")).not.toBeNull();
  document.querySelector<HTMLButtonElement>('[aria-label="Скрыть структуру"]')!.click(); flushSync();
  expect(document.querySelector(".outline-open")!.closest(".editor-area")).not.toBeNull();
  localStorage.removeItem("bars-editor-outline");
});

it("повторное открытие открытого документа оставляет тот же буфер", async () => {
  const reference: DocumentReference = { path: "docs/a.md", title: "Документ", first_line: 0, last_line: 0 };
  const panel = await mounted(reference);
  const buffer = editors.get("C:/fragment", "docs/a.md")!;
  await panel.open({ ...reference });
  expect(editors.get("C:/fragment", "docs/a.md")).toBe(buffer);
  expect(buffer.views).toBe(1);
});
