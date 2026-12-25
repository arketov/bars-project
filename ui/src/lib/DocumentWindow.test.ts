// Этап 3.4.2 (Т-40, НФТ-5): закрытие отдельного окна документа записывает правки; при отказе спрашивает.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import DocumentWindow from "./DocumentWindow.svelte";
import { app } from "./app.svelte";
import { call, documentRead, documentRevision, documentWindowClose, documentWrite } from "./api";
import { editors } from "./editors.svelte";
import { unsavedPrompt } from "./unsaved.svelte";
import { moved } from "./moved.svelte";
import type { Change } from "./window-updates";

const listeners = new Map<string, (event?: {payload:Change}) => void | Promise<void>>();
let snapshotRevision = 0;
/** События, на которые окно подписалось как на своё, а не на любое. */
const ownWindow: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string, args: Record<string,unknown>) => {
  if (command === "keybindings_get") return {profile:{version:1,revision:0,platforms:{}},error:null,recovery:null};
  if (command === "window_observe") return args.project ? {project:args.project,subscription:args.project,epoch:1} : null;
  if (command === "window_snapshot") return {project:"C:/p",subscription:args.subscription,epoch:1,revisions:[++snapshotRevision,snapshotRevision,0],parts:{index:{revision:snapshotRevision,state:"ready",value:await call("tree",{project:"C:/p",cwd:"C:/p"})}}};
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: () => Promise<void>) => { listeners.set(name, handler); return () => listeners.delete(name); }),
  emit: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (name: string, handler: () => Promise<void>) => { ownWindow.push(name); listeners.set(name, handler); return () => listeners.delete(name); },
  }),
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  call: vi.fn(), documentRead: vi.fn(), documentRevision: vi.fn(), documentWrite: vi.fn(), documentWindowClose: vi.fn(), inTauri: () => true,
}));

const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(); };
const read = (text: string, revision: string) => ({ status: "ok" as const, text, revision, eol: "lf" as const, bom: false, size: 5, read_only: null });
let component: ReturnType<typeof mount> | undefined;

beforeEach(async () => {
  listeners.clear();
  ownWindow.length = 0;
  snapshotRevision = 0;
  vi.mocked(call).mockReset();
  vi.mocked(call).mockImplementation(async (method: string) => method === "read" ? ({ title: "А", text: "# а\n" } as never) : method === "tree" ? ({docs_root:"docs",documents:[]} as never) : method === "project_observe" ? ({saved:true} as never) : new Promise(() => {}));
  vi.mocked(documentRead).mockResolvedValue(read("# а\n", "r1"));
  vi.mocked(documentWrite).mockReset(); vi.mocked(documentRevision).mockReset(); vi.mocked(documentWindowClose).mockReset();
  vi.mocked(documentWindowClose).mockResolvedValue(undefined);
  component = mount(DocumentWindow, { target: document.body, props: { project: "C:/p", path: "docs/a.md" } });
  flushSync(); await settle(); await settle();
});
afterEach(() => {
  app.stop();
  if (component) unmount(component); component = undefined; document.body.innerHTML = "";
  unsavedPrompt.pending?.resolve("cancel");
  const buffer = editors.get("C:/p", "docs/a.md"); if (buffer) editors.discard(buffer);
});

it("окно показывает один документ в редакторе и подписано его именем; ссылки идут в основное окно", () => {
  expect(document.querySelector('section[data-document-path="docs/a.md"] .cm-editor')).not.toBeNull();
  expect(document.title).toBe("a.md — bars");
  expect(app.documentWindow).toBe(true);
  expect(document.querySelector(".workspace, .dv-dockview")).toBeNull();
  expect(listeners.has("bars://document-close-request")).toBe(true);
});

it("просьбу закрыться окно слушает только свою: глобальная подписка получила бы и чужие", () => {
  expect(ownWindow).toEqual(["bars://document-close-request"]);
  expect(vi.mocked(listen).mock.calls.map(([name]) => name)).not.toContain("bars://document-close-request");
});

it("Ctrl+B размечает выделенное один раз; свои сочетания читаются из профиля", async () => {
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("keybindings_get"));
  const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
  view.focus();
  view.dispatch({ selection: { anchor: 2, head: 3 } });
  const event = new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event); flushSync();
  expect(event.defaultPrevented).toBe(true);
  expect(editors.get("C:/p", "docs/a.md")!.text).toBe("# **а**\n");
  // Без фокуса в редакторе клавиша не перехватывается.
  view.contentDOM.blur();
  const outside = new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true });
  document.body.dispatchEvent(outside); flushSync();
  expect(outside.defaultPrevented).toBe(false);
});

it("у удалённого документа кнопка называет окно, а не вкладку, и закрывает его", async () => {
  editors.get("C:/p", "docs/a.md")!.status = "deleted"; flushSync();
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".banner button")];
  expect(buttons.map((button) => button.textContent)).toEqual(["Записать заново", "Закрыть окно"]);
  buttons[1].click(); await settle();
  expect(documentWindowClose).toHaveBeenCalledOnce();
});

it("закрытие окна с несохранённой правкой сначала записывает её, потом закрывает окно", async () => {
  const buffer = editors.get("C:/p", "docs/a.md")!;
  vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
  buffer.edit("# а\nправка\n");
  await listeners.get("bars://document-close-request")!();
  expect(documentWrite).toHaveBeenCalledWith("C:/p", "docs/a.md", "# а\nправка\n", "r1", "lf", false);
  expect(documentWindowClose).toHaveBeenCalledOnce();
});

it("если запись не удалась, окно не закрывается, пока пользователь не решит: «Вернуться» оставляет окно", async () => {
  const buffer = editors.get("C:/p", "docs/a.md")!;
  vi.mocked(documentWrite).mockResolvedValue({ status: "conflict", revision: "r9" });
  buffer.edit("# а\nправка\n");
  const closing = listeners.get("bars://document-close-request")!();
  await settle();
  expect(unsavedPrompt.pending?.items).toEqual([buffer]);
  unsavedPrompt.pending!.resolve("cancel");
  await closing;
  expect(documentWindowClose).not.toHaveBeenCalled();
  expect(buffer.text).toBe("# а\nправка\n");
});

it("«Закрыть без записи» закрывает окно и отбрасывает правки", async () => {
  const buffer = editors.get("C:/p", "docs/a.md")!;
  vi.mocked(documentWrite).mockResolvedValue({ status: "conflict", revision: "r9" });
  buffer.edit("# а\nправка\n");
  const closing = listeners.get("bars://document-close-request")!();
  await settle();
  unsavedPrompt.pending!.resolve("discard");
  await closing;
  expect(documentWindowClose).toHaveBeenCalledOnce();
  expect(editors.get("C:/p", "docs/a.md")).toBeUndefined();
});

it("дерево для `[[` обновляется по ревизии воркера, без локального debounce или опроса (3.5.7)", async () => {
  vi.mocked(call).mockImplementation(async (method: string) => method === "tree" ? ({ docs_root: "docs", documents: [] } as never) : method === "project_observe" ? ({saved:true} as never) : new Promise(() => {}));
  vi.mocked(documentRevision).mockResolvedValue({ status: "ok", revision: "r1" } as never);
  const trees = () => vi.mocked(call).mock.calls.filter(([method]) => method === "tree").length;
  const before = trees();
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(20_000);
    expect(trees()).toBe(before);
    await moved.accept({ project: "C:/p", from: "docs/x.md", to: "docs/y.md" });
    await moved.accept({ project: "C:/p", from: "docs/y.md", to: "docs/z.md" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(trees()).toBe(before);
    await listeners.get("bars://project-changed")!({payload:{project:"C:/p",subscription:"C:/p",epoch:1,revisions:[2,2,0]}});
    await vi.advanceTimersByTimeAsync(10);
    expect(trees()).toBe(before + 1);
    vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
    editors.get("C:/p", "docs/a.md")!.edit("# а\nправка\n");
    await editors.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(trees()).toBe(before + 1);
    await listeners.get("bars://project-changed")!({payload:{project:"C:/p",subscription:"C:/p",epoch:1,revisions:[3,3,0]}});
    await vi.advanceTimersByTimeAsync(10);
    expect(trees()).toBe(before + 2);
  } finally { vi.useRealTimers(); }
});

it("Ctrl+S записывает сразу, Ctrl+Shift+E переключает исходник и рендер", async () => {
  const buffer = editors.get("C:/p", "docs/a.md")!;
  vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
  buffer.edit("# а\nправка\n");
  const section = document.querySelector<HTMLElement>("section.document")!;
  const press = (code: string, shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key: code, code, ctrlKey: true, shiftKey, bubbles: true, cancelable: true });
    section.dispatchEvent(event); flushSync();
    return event.defaultPrevented;
  };
  expect(press("KeyS")).toBe(true);
  await settle();
  expect(documentWrite).toHaveBeenCalledWith("C:/p", "docs/a.md", "# а\nправка\n", "r1", "lf", false);
  expect(press("KeyE", true)).toBe(true);
  expect(section.querySelector(".md")).not.toBeNull();
});

it("переименование открытого документа не создаёт редактор заново: буфер и отмена переезжают на новый путь", async () => {
  const node = document.querySelector<HTMLElement>(".cm-editor")!, view = EditorView.findFromDOM(node)!;
  const buffer = editors.get("C:/p", "docs/a.md")!;
  vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r2" });
  vi.mocked(documentRevision).mockResolvedValue({ status: "ok", revision: "r2" } as never);
  view.dispatch({ changes: { from: view.state.doc.length, insert: "правка\n" }, userEvent: "input.type" }); flushSync();
  await editors.flush(); await settle();
  try {
    await moved.accept({ project: "C:/p", from: "docs/a.md", to: "docs/b.md" });
    await settle(); await settle();
    expect(document.querySelector(".cm-editor")).toBe(node);
    expect(editors.get("C:/p", "docs/b.md")).toBe(buffer);
    // Смена состояния буфера после переноса не пересоздаёт его: attach не отслеживается эффектом.
    vi.mocked(documentWrite).mockResolvedValue({ status: "saved", revision: "r3" });
    expect(undo(view)).toBe(true); flushSync();
    await editors.flush(); await settle(); await settle();
    expect(editors.get("C:/p", "docs/b.md")).toBe(buffer);
    expect(buffer.views).toBe(1);
    expect(documentWrite).toHaveBeenLastCalledWith("C:/p", "docs/b.md", "# а\n", "r2", "lf", false);
  } finally { editors.discard(buffer); }
});
