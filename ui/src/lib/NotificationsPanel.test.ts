import { afterEach, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import Notifications from "./Notifications.svelte";
import { app } from "./app.svelte";

const components: ReturnType<typeof mount>[] = [];
afterEach(async () => { for (const component of components.splice(0)) await unmount(component); document.body.innerHTML = ""; app.notifications = []; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows progress, closes on Escape and restores focus", async () => {
  app.notifications = [{ id: "test", title: "Загрузка · bge", text: "Скачивание", percent: 42, active: true, bad: false, unread: false }];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  const button = target.querySelector("button")!;
  button.click(); await tick(); flushSync();
  expect(target.querySelector("progress")?.value).toBe(42);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); flushSync();
  expect(target.querySelector("section")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("shows empty state and closes on outside click", async () => {
  app.notifications = [];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  expect(target.textContent).toContain("Уведомлений пока нет");
  document.body.click(); flushSync();
  expect(target.querySelector("section")).toBeNull();
});

it("reads only intersecting cards and traps Tab within the panel", async () => {
  const callbacks: IntersectionObserverCallback[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { callbacks.push(callback); }
    observe() {} disconnect() {}
  });
  const read = vi.spyOn(app, "readNotifications").mockImplementation(() => {});
  app.notifications = [{ id: "visible", title: "Проверка", text: "В работе", active: true, bad: false, unread: true, percent: null }, { id: "hidden", title: "Ошибка", text: "Сбой", active: false, bad: true, unread: true, percent: null }];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  expect(read).not.toHaveBeenCalled();
  callbacks[1]([{ isIntersecting: false, intersectionRatio: 0 } as IntersectionObserverEntry], {} as IntersectionObserver);
  expect(read).not.toHaveBeenCalled();
  callbacks[0]([{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry], {} as IntersectionObserver);
  expect(read).toHaveBeenCalledWith("visible", undefined);
  const panel = target.querySelector("section")!;
  const buttons = panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
  buttons[buttons.length - 1].focus();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true }));
  expect(document.activeElement).toBe(buttons[0]);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }));
  expect(document.activeElement).toBe(buttons[buttons.length - 1]);
});

it("называет проект именем, а путь оставляет в подсказке (ISS-51)", async () => {
  app.projects = [{ path: "C:\work\ai-bots", name: "ai-bots" } as never];
  app.notifications = [{ id: "p", title: "Проверка", text: "В работе", active: true, bad: false, unread: false, percent: null, project: "C:\work\ai-bots" }];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  const subject = target.querySelector<HTMLElement>(".subject")!;
  expect(subject.textContent).toBe("ai-bots");
  expect(subject.title).toBe("C:\work\ai-bots");
});

it("прочитанная строка остаётся тем же элементом: полоса гаснет переходом", async () => {
  app.notifications = [{ id: "same", title: "Проверка", text: "Готово", active: false, bad: false, unread: true, percent: null }];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  const row = target.querySelector("article")!;
  app.notifications = app.notifications.map(n => ({ ...n, unread: false })); flushSync();
  expect(target.querySelector("article")).toBe(row);
  expect(row.classList.contains("unread")).toBe(false);
});

it("прочитанная строка не наблюдается: отметка не заводит наблюдателей по кругу", async () => {
  let observers = 0;
  vi.stubGlobal("IntersectionObserver", class {
    constructor() { observers += 1; }
    observe() {} disconnect() {}
  });
  app.notifications = [{ id: "one", title: "Проверка", text: "Готово", active: false, bad: false, unread: true, percent: null }];
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  const before = observers;
  expect(before).toBeGreaterThan(0);
  app.notifications = app.notifications.map(n => ({ ...n, unread: false })); flushSync();
  app.notifications = app.notifications.map(n => ({ ...n })); flushSync();
  expect(observers).toBe(before);
});

it("вариант модели подписан по-русски, у внешнего источника без ускорителя", async () => {
  const operation = { id: 1, state: "success", source: "explicit", started_at: "2026-10-18T10:00:00Z" };
  app.notifications = ["builtin · Auto", "builtin · cpu", "local-openai · Cpu"].map((variant, id) => ({ id: String(id), title: "Подготовка", text: "Готово", active: false, bad: false, unread: false, percent: null, operation: { ...operation, model: "m", variant } as never }));
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  expect([...target.querySelectorAll(".variant")].map(node => node.textContent!.trim())).toEqual(["· встроенная · GPU, если доступен", "· встроенная · только CPU", "· локальный адрес"]);
});

it("у проверки файлов не пишет «Сохранён прежний индекс», у неприменённой переиндексации пишет", async () => {
  const operation = { id: 1, state: "success", source: "explicit", started_at: "2026-10-18T10:00:00Z", finished_at: "2026-10-18T10:00:01Z", target_available: true, error: null, report: { added: 0, changed: 0, removed: 0, unchanged: 1, problems: 0, index_applied: false } };
  app.notifications = ["scan", "rebuild"].map(kind => ({ id: kind, title: kind, text: "Итог", active: false, bad: false, unread: false, percent: null, operation: { ...operation, kind } as never }));
  const target = document.createElement("div"); document.body.append(target);
  components.push(mount(Notifications, { target })); flushSync();
  target.querySelector("button")!.click(); await tick(); flushSync();
  for (const button of [...target.querySelectorAll<HTMLButtonElement>("button.details")].filter(b => b.textContent === "Подробнее")) {
    button.click(); flushSync();
    const details = target.querySelector(".operation-details")!.textContent!;
    const scan = button.closest("article")!.querySelector(".heading b")!.textContent === "scan";
    expect(details).toContain(scan ? "Проверка файлов не изменяет индекс" : "Сохранён прежний индекс");
    if (scan) expect(details).not.toContain("Сохранён прежний индекс");
  }
});
