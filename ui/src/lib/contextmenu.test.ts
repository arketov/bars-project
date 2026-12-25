import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { app } from "./app.svelte";
import { insertInto, itemsFor, place } from "./contextmenu";
import ContextMenu from "./ContextMenu.svelte";
import { registerTabHost } from "./workspace-tabs";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), call: vi.fn(async () => ({})), documentEditors: vi.fn(async () => []) }));

function field(tag: "input" | "textarea", value: string, start = 0, end = 0) {
  const el = document.createElement(tag);
  document.body.append(el);
  el.value = value;
  el.setSelectionRange(start, end);
  return el;
}

describe("itemsFor", () => {
  it("в поле без выделения: вставить и выделить всё", () => {
    expect(itemsFor(field("input", "текст")).map((i) => i.action)).toEqual(["paste", "selectAll"]);
  });
  it("в поле с выделением добавляется копирование", () => {
    expect(itemsFor(field("textarea", "текст", 0, 2)).map((i) => i.action)).toEqual(["copy", "paste", "selectAll"]);
  });
  it("в поле только для чтения нет вставки", () => {
    const el = field("input", "abc", 0, 1);
    el.readOnly = true;
    expect(itemsFor(el).map((i) => i.action)).toEqual(["copy", "selectAll"]);
  });
  it("флажок и обычный элемент без выделения — меню нет", () => {
    const box = document.createElement("input");
    box.type = "checkbox";
    document.body.append(box);
    expect(itemsFor(box)).toEqual([]);
    expect(itemsFor(document.createElement("div"))).toEqual([]);
  });
});

describe("insertInto", () => {
  it("вставляет на место выделения и шлёт input", () => {
    const el = field("textarea", "abcd", 1, 3);
    let fired = 0;
    el.addEventListener("input", () => fired++);
    insertInto(el, "X");
    expect(el.value).toBe("aXd");
    expect(fired).toBe(1);
  });
  it("в однострочное поле вставляет без переносов", () => {
    const el = field("input", "", 0, 0);
    insertInto(el, "а\nб");
    expect(el.value).toBe("а б");
  });
});

describe("place", () => {
  it("не выпускает меню за границы окна", () => {
    expect(place(990, 790, 200, 100, 1000, 800)).toEqual({ left: 796, top: 696 });
    expect(place(10, 10, 200, 100, 1000, 800)).toEqual({ left: 10, top: 10 });
  });
});

describe("ContextMenu с клавиатуры", () => {
  let component: ReturnType<typeof mount> | undefined;
  let unregister: (() => void) | undefined;
  const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(); };
  const items = () => document.querySelectorAll('[role="menuitem"]');
  const press = async (key: string, shiftKey = false) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
    await settle();
  };
  function start() {
    app.current = "C:/проект";
    component = mount(ContextMenu, { target: document.body.appendChild(document.createElement("div")) });
    flushSync();
  }
  afterEach(async () => {
    if (component) await unmount(component);
    component = undefined;
    unregister?.();
    app.current = null;
    document.body.replaceChildren();
  });

  it.each(["panel-tab", "file"])("Shift+F10 на вкладке открывает меню её содержимого (%s), Escape возвращает на вкладку", async (kind) => {
    unregister = registerTabHost({ panelAt: () => "panel", state: () => ({ others: 1, right: 0, canMove: true }), run: async () => {} });
    const tab = document.body.appendChild(document.createElement("div"));
    tab.className = "dv-tab";
    tab.setAttribute("role", "tab");
    tab.tabIndex = 0;
    const inner = tab.appendChild(document.createElement("div"));
    inner.dataset.menuKind = kind;
    inner.dataset.menuPlace = "tab";
    if (kind === "file") inner.dataset.documentPath = "docs/a.md";
    start();
    tab.focus();
    await press("F10", true);
    expect(items().length).toBeGreaterThan(0);
    await press("Escape");
    expect(items()).toHaveLength(0);
    expect(document.activeElement).toBe(tab);
  });

  it("в окне документа пункты шапки доступны, хотя список проектов там не читается", async () => {
    const header = document.body.appendChild(document.createElement("header"));
    header.dataset.documentPath = "docs/a.md";
    header.dataset.menuKind = "file";
    header.dataset.menuPlace = "header";
    start();
    app.projects = [];
    app.documentWindow = true;
    try {
      header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      await settle();
      expect([...items()].map((item) => item.getAttribute("aria-disabled"))).not.toContain("true");
      const labels = [...items()].map((item) => item.textContent ?? "");
      expect(labels).toHaveLength(4);
      expect(labels.join()).not.toMatch(/Переименовать|Переместить|Удалить|новом окне/);
    } finally { app.documentWindow = false; }
  });

  it("Escape в выборе цвета возвращает фокус на строку дерева", async () => {
    const row = document.body.appendChild(document.createElement("div"));
    row.tabIndex = 0;
    row.dataset.treeKind = "module";
    start();
    row.focus();
    row.dispatchEvent(new CustomEvent("bars-tree-style", { bubbles: true, detail: { project: "C:/проект", docsRoot: "docs", path: "docs/features", element: row } }));
    await settle();
    expect(document.querySelector(".picker")!.contains(document.activeElement)).toBe(true);
    await press("Escape");
    expect(document.querySelector(".picker")).toBeNull();
    expect(document.activeElement).toBe(row);
  });
});
