import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Workspace from "./Workspace.svelte";
import WorkspaceDocument from "./WorkspaceDocument.svelte";
import { app } from "./app.svelte";
import { editors } from "./editors.svelte";
import { moved } from "./moved.svelte";
import { EditorView } from "@codemirror/view";
import { decodeLayout, documentId, layoutKey } from "./workspace-layout";
import { call } from "./api";
import { mockCall } from "./mock";
import { settings } from "./settings.svelte";
import { BarsError, type SettingsOutput } from "./types";
import { keybindings } from './keybindings.svelte';
import { treeState } from './tree-state.svelte';
import { viewKey } from './view-key';
import { buildTree } from './tree';
import { appearance } from './appearance.svelte';
import { emptyAppearance } from './appearance';
vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), call: vi.fn() }));
let component: ReturnType<typeof mount> | undefined;
const project = { path: "C:/А", name: "А", docs_root: "docs", state: "ready" as const, modules: [{ name: "manual", documents: 1 }] };
const hit = (path: string) => ({ path, title: path, first_line: 3, last_line: 4 });
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flushSync(); };

it("дерево подсвечивает документ активной вкладки, вкладка показывает путь, закрытие снимает подсветку", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А", missing: false }; flushSync(); await settle();
  app.viewer = { hit: hit("docs/b.md"), title: "Б", text: "# Б", missing: false }; flushSync(); await settle();
  const tab = (path: string) => document.querySelector<HTMLElement>(`[data-workspace-panel="document:${path}"]`)!;
  expect(treeState.shown?.path).toBe("docs/b.md");
  expect(tab("docs/a.md").title).toBe("docs/a.md");
  app.viewer = { hit: { ...hit("docs/b.md"), wt: "ветка" }, title: "Б", text: "# Б", missing: false }; flushSync(); await settle();
  expect(treeState.shown).toMatchObject({ wt: "ветка", path: "docs/b.md" });
  expect(app.activeDocument).toBeNull();
  const shown = document.querySelector<HTMLElement>(`[data-workspace-panel="document:docs/b.md:wt:ветка"]`)!;
  shown.closest('[role="tab"]')!.querySelector<HTMLElement>('.dv-default-tab-action')!.click(); flushSync(); await settle();
  expect(treeState.shown?.wt ?? null).toBeNull();
});
it("меню «Панели» закрывается щелчком мимо него и по Escape с возвратом фокуса на кнопку", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === "Панели ▾")!;
  button.click(); flushSync();
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); flushSync();
  expect(document.querySelector('.menu')).toBeNull();
  button.click(); flushSync();
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); flushSync();
  expect(document.querySelector('.menu')).toBeNull();
  expect(document.activeElement).toBe(button);
});
it("пустой выбор выключает «снять галочки», Escape очищает фильтр", async () => {
  app.selected = new Set(); app.filter = "руководство";
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Сбросить область поиска"]')!.disabled).toBe(true);
  document.querySelector('[aria-label="Фильтр документов"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); flushSync();
  expect(app.filter).toBe("");
});
it("после перемещения открытая вкладка получает новый путь и повторно не дублируется", async () => {
  component = mount(Workspace,{target:document.body}); flushSync(); await settle();
  app.viewer = {hit:hit("docs/a.md"),title:"А",text:"# А",missing:false}; flushSync(); await settle();
  await moved.accept({project:project.path,from:"docs/a.md",to:"docs/new.md"}); flushSync(); await settle();
  expect(document.querySelector('[data-document-path="docs/new.md"]')).not.toBeNull();
  app.viewer = {hit:hit("docs/new.md"),title:"А",text:"# А",missing:false}; flushSync(); await settle();
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(Object.values(saved.layout.panels).filter((p: any) => p.params?.kind === "document")).toHaveLength(1);
  expect(() => decodeLayout(JSON.stringify(saved), project.path)).not.toThrow();
  // Новый файл с прежним именем открывается отдельно от перемещённого документа.
  app.viewer = {hit:hit("docs/a.md"),title:"Другой А",text:"# Другой",missing:false}; flushSync(); await settle();
  const next = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(Object.values(next.layout.panels).filter((p: any) => p.params?.kind === "document")).toHaveLength(2);
  expect(() => decodeLayout(JSON.stringify(next),project.path)).not.toThrow();
});
beforeEach(() => {
  keybindings.active = {}; keybindings.recording = false;
  localStorage.clear(); vi.mocked(call).mockReset();
  vi.mocked(call).mockImplementation(() => new Promise(() => {}));
  app.projects = [project]; app.current = project.path; app.view = "main"; app.settingsTab = "models"; app.navigationVersion = 0; app.topicsVersion = 0;
  app.workerDown = null; app.viewer = null; app.topicsOpen = false; app.tree = []; app.activity = null;
  app.results = null; app.searchError = null; app.searching = false; app.consentOpen = false; app.deletingProject = null;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

it('горячая клавиша RU открывает общий поиск; повтор фокусирует запрос, IME не выполняется', async () => {
  component=mount(Workspace,{target:document.body});flushSync();await settle();
  app.openSettings();flushSync();await settle();
  const send=(options:KeyboardEventInit={})=>window.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true,code:'KeyF',key:'А',ctrlKey:true,shiftKey:true,...options}));
  send({isComposing:true});flushSync();
  expect(document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!.open).toBe(false);
  send();flushSync();await settle();
  const modal=document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!;
  expect(modal.open).toBe(true);
  modal.querySelector<HTMLElement>('button')!.focus();send();flushSync();
  expect(document.activeElement).toBe(modal.querySelector('textarea'));
});

it('список команд сохраняет цель вкладки и доступен кнопкой после снятия сочетания', async () => {
  component=mount(Workspace,{target:document.body});flushSync();await settle();
  await openDoc('docs/a.md');
  window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyP',key:'З',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}));flushSync();await settle();
  const modal=document.querySelector<HTMLDialogElement>('dialog[aria-label="Список действий"]')!;
  expect(modal.open).toBe(true);
  const query=modal.querySelector<HTMLInputElement>('input')!;query.value='Закрыть вкладку';query.dispatchEvent(new Event('input',{bubbles:true}));flushSync();
  query.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));flushSync();await settle();
  await settle();
  expect(document.querySelector('[data-workspace-panel="document:docs/a.md"]')).toBeNull();
  keybindings.active={'commands.open':null};
  document.querySelector<HTMLButtonElement>('[aria-label="Список действий"]')!.click();flushSync();expect(modal.open).toBe(true);
});

it('список команд: слова в любом порядке, доступные команды раньше недоступных', async()=>{
  component=mount(Workspace,{target:document.body});flushSync();await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Список действий"]')!.click();flushSync();
  const modal=document.querySelector<HTMLDialogElement>('dialog[aria-label="Список действий"]')!;
  const rows=()=>[...modal.querySelectorAll('[role="option"]')];
  const off=rows().map(row=>row.getAttribute('aria-disabled')==='true');
  expect(off).toContain(true);
  expect(off.indexOf(true)).toBeGreaterThan(off.lastIndexOf(false));
  const query=modal.querySelector<HTMLInputElement>('input')!;
  query.value='клавиш сочетания';query.dispatchEvent(new Event('input',{bubbles:true}));flushSync();
  expect(rows()[0].textContent).toContain('Сочетания клавиш');
});

it('команда настроек клавиатуры не сбрасывается обычным открытием панели', async()=>{
  component=mount(Workspace,{target:document.body});flushSync();await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Список действий"]')!.click();flushSync();
  const query=document.querySelector<HTMLInputElement>('dialog[aria-label="Список действий"] input')!;
  query.value='Сочетания клавиш';query.dispatchEvent(new Event('input',{bubbles:true}));flushSync();
  query.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));flushSync();await settle();
  expect(app.view).toBe('settings');
  expect(app.settingsTab).toBe('keybindings');
});


it("глобальный поиск из настроек переносит те же узлы и не меняет раскладку", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const query = document.querySelector<HTMLTextAreaElement>('textarea')!;
  const tree = document.querySelector('aside');
  app.query = "сохранить"; app.selected = new Set(["manual"]); app.filter = "папка";
  app.openSettings("logs"); flushSync(); await settle();
  const layout = localStorage.getItem(layoutKey(project.path));
  const launcher = document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!;
  launcher.focus(); launcher.click(); flushSync(); await settle();
  const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!;
  expect(dialog.open).toBe(true); expect(dialog.querySelector('textarea')).toBe(query);
  expect(dialog.querySelector('aside')).toBe(tree); expect(document.activeElement).toBe(query);
  dialog.dispatchEvent(new Event('cancel', { cancelable: true })); flushSync(); await settle();
  expect(dialog.open).toBe(false); expect(document.activeElement).toBe(launcher);
  expect(document.querySelector('[data-panel-kind="search"] textarea')).toBe(query);
  expect(localStorage.getItem(layoutKey(project.path))).toBe(layout);
  expect(app.query).toBe("сохранить");
  expect([...app.selected]).toEqual(["manual"]); expect(app.filter).toBe("папка");
});

it("глобальный поиск сохраняет общий ввод после восстановления пустого центра", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const query = document.querySelector('textarea');
  document.querySelector('[data-workspace-panel="search"]')!.closest('[role="tab"]')!.querySelector<HTMLElement>('.dv-default-tab-action')!.click();
  flushSync(); await settle();
  const layout = localStorage.getItem(layoutKey(project.path));
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync(); await settle();
  expect(document.querySelector('dialog[aria-label="Глобальный поиск"] textarea')).toBe(query);
  document.querySelector<HTMLButtonElement>('[aria-label="Закрыть поиск"]')!.click(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="search"] textarea')).toBe(query);
  expect(document.querySelector('.column aside')).not.toBeNull();
  expect(localStorage.getItem(layoutKey(project.path))).toBe(layout);
});

it("смена проекта закрывает слой; тот же поиск возвращается в новые панели", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const surface = document.querySelector('[data-panel-kind="search"] .shared-surface');
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync();
  const next = { ...project, path: "C:/Б", name: "Б" }; app.projects = [project, next];
  await app.select(null); app.current = next.path; flushSync(); await settle();
  expect(document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!.open).toBe(false);
  expect(document.querySelector('[data-panel-kind="search"] .shared-surface')).toBe(surface);
});

it("чтение из слоя завершает переход документом с фокусом, включая удалённый файл", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.openSettings(); flushSync(); await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync();
  let resolve!: (value: unknown) => void;
  vi.mocked(call).mockImplementation(() => new Promise(done => resolve = done));
  const reading = app.openDocument(hit('docs/a.md'));
  expect(document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!.open).toBe(true);
  resolve({ title: 'А', text: '# А\n\nТекст' }); await reading; await settle();
  expect(document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!.open).toBe(false);
  expect(document.activeElement).toBe(document.querySelector('.document header'));
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync();
  app.viewer = { hit: hit('docs/deleted.md'), title: 'Удалён', text: '', missing: true }; flushSync(); await settle();
  expect(document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!.open).toBe(false);
  expect(document.activeElement?.closest('.document')?.textContent).toContain('Файл не найден');
  const missing = document.activeElement?.closest('.document')?.textContent ?? '';
  expect(missing).toContain('Закрыть вкладку'); expect(missing).toContain('Создать файл'); expect(missing).not.toContain('Обновить выдачу');
});

it("слой сохраняет общий запрос, показывает ошибку и передаёт согласие на переиндексацию", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync();
  const modal = document.querySelector<HTMLDialogElement>('dialog[aria-label="Глобальный поиск"]')!;
  const stepper = modal.querySelector<HTMLButtonElement>('[aria-label="Больше"]')!;
  stepper.click(); flushSync();
  const count = app.count;
  modal.querySelector<HTMLButtonElement>('[aria-label="Закрыть поиск"]')!.click(); flushSync();
  expect(app.count).toBe(count);
  app.searchError = new BarsError('Провайдер недоступен', 'provider_error'); flushSync();
  document.querySelector<HTMLButtonElement>('[aria-label="Глобальный поиск"]')!.click(); flushSync();
  expect(modal.textContent).toContain('Embed-провайдер не ответил');
  expect(modal.textContent).toContain('provider_error');
  app.projects = [{ ...project, state: 'reindex_required' }]; flushSync();
  expect(modal.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);
  expect(modal.textContent).toContain('Поиск ждёт переиндексации');
  expect(vi.mocked(call).mock.calls.some(([method]) => method === 'reindex')).toBe(false);
  [...modal.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Переиндексировать…')!.click(); flushSync();
  expect(app.consentOpen).toBe(true); expect(modal.open).toBe(false);
  app.count = null;
});
afterEach(async () => { if (component) await unmount(component); component = undefined; document.body.replaceChildren(); app.viewer = null; app.current = null; settings.draft = null; settings.saved = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it("несколько документов справа, подсветка и режим вкладки сохраняются при переключении", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.query = "сохранить запрос";
  const searchHit = { ...hit("docs/a.md"), text: "Секретный фрагмент выдачи" };
  app.viewer = { hit: searchHit, title: "А", text: "# А\n\nНайдено\nтут", missing: false }; flushSync(); await settle();
  app.viewer = { hit: hit("docs/b.md"), title: "Б", text: "# Б\n\nВторой", missing: false }; flushSync(); await settle();
  expect(document.querySelectorAll('[data-panel-kind="document"]')).toHaveLength(2);
  const a = document.querySelector('section[data-document-path="docs/a.md"]')!;
  expect(document.querySelector('[role="tab"] [data-document-path="docs/a.md"]')).not.toBeNull();
  expect(a.querySelector('.cm-editor')).not.toBeNull();
  expect(a.querySelector('.cm-line.cm-hit')?.textContent).toContain("Найдено");
  expect(app.query).toBe("сохранить запрос");
  await settle();
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(Object.keys(saved.layout.panels)).toContain(documentId("docs/a.md"));
  expect(JSON.stringify(saved)).not.toContain("Найдено");
  expect(JSON.stringify(saved)).not.toContain("Секретный фрагмент выдачи");
});
it("документ открывается в редакторе; правка меняет рендер и состояние, глаз переключает вид", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А\n\nТекст", missing: false }; flushSync(); await settle();
  const section = document.querySelector<HTMLElement>('section[data-document-path="docs/a.md"]')!;
  expect(section.querySelector('.cm-content')?.getAttribute("contenteditable")).toBe("true");
  expect(section.querySelector('.md')).toBeNull();
  const buffer = editors.get(project.path, "docs/a.md")!;
  buffer.edit("# А\n\nПравленный текст"); flushSync();
  expect(section.querySelector('[role="status"]')?.textContent).toBe("Изменено");
  section.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click(); flushSync(); await settle();
  expect(section.querySelector('.md')?.textContent).toContain("Правленный текст");
  expect(section.querySelector('.cm-editor')).toBeNull();
  editors.discard(buffer);
});
it("Ctrl+Ж по физической клавише B делает выделение жирным в редакторе, а вне редактора не срабатывает", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: { ...hit("docs/a.md"), first_line: 0, last_line: 0 }, title: "А", text: "# А\n\nТекст", missing: false }; flushSync(); await settle();
  const cm = EditorView.findFromDOM(document.querySelector<HTMLElement>('section[data-document-path="docs/a.md"] .cm-editor')!)!;
  const buffer = editors.get(project.path, "docs/a.md")!;
  cm.dispatch({ selection: { anchor: 5, head: 10 } }); cm.focus();
  const press = (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "KeyB", key: "и", ctrlKey: true }));
  press(cm.contentDOM); flushSync(); await settle();
  expect(buffer.text).toBe("# А\n\n**Текст**");
  expect(buffer.status).toBe("dirty");
  (document.activeElement as HTMLElement | null)?.blur();
  cm.dispatch({ selection: { anchor: 7, head: 11 } });
  press(document.body); flushSync(); await settle();
  expect(buffer.text).toBe("# А\n\n**Текст**");
  editors.discard(buffer);
});
it.each(["крестик", "колёсико"])("%s: при конфликте «Вернуться» оставляет вкладку, «Закрыть без записи» закрывает", async (gesture) => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А", missing: false }; flushSync(); await settle();
  const buffer = editors.get(project.path, "docs/a.md")!;
  buffer.edit("# А моя"); buffer.status = "conflict"; buffer.message = "Файл изменён на диске."; buffer.diskRevision = "внешняя"; flushSync();
  const section = document.querySelector('section[data-document-path="docs/a.md"]')!;
  expect([...section.querySelectorAll("button")].map(b => b.textContent?.trim())).toEqual(expect.arrayContaining(["Оставить мою версию", "Взять версию с диска", "Сохранить мою рядом"]));
  const tab = () => document.querySelector('[role="tab"] [data-document-path="docs/a.md"], [role="tab"][data-document-path="docs/a.md"]');
  const closeTab = () => {
    if (gesture === "крестик") (tab()!.closest('[role="tab"]')!.querySelector('.dv-default-tab-action') as HTMLElement).click();
    else tab()!.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  };
  closeTab(); flushSync(); await settle();
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("docs/a.md");
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === "Вернуться")!.click(); flushSync(); await settle();
  expect(tab()).not.toBeNull();
  expect(buffer.text).toBe("# А моя");
  closeTab(); flushSync(); await settle();
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === "Закрыть без записи")!.click(); flushSync(); await settle();
  expect(tab()).toBeNull();
  expect(editors.get(project.path, "docs/a.md")).toBeUndefined();
});

it("крестик отменяет штатное закрытие, но пропускает click к списку Dockview", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А", missing: false }; flushSync(); await settle();
  const tab = document.querySelector<HTMLElement>('[role="tab"] [data-document-path="docs/a.md"]')!;
  const bubble = vi.fn((event: Event) => expect(event.defaultPrevented).toBe(true));
  tab.parentElement!.addEventListener("click", bubble, { once: true });
  tab.querySelector<HTMLElement>(".dv-default-tab-action")!.click();
  expect(bubble).toHaveBeenCalledOnce();
  await settle();
  expect(document.querySelector('[role="tab"] [data-document-path="docs/a.md"]')).toBeNull();
});

it("колёсико закрывает служебную вкладку без автопрокрутки; другие кнопки её не закрывают", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const tab = document.querySelector<HTMLElement>('[data-workspace-panel="search"]')!;
  for (const button of [0, 2]) {
    tab.dispatchEvent(new MouseEvent("auxclick", { button, bubbles: true, cancelable: true }));
    expect(tab.isConnected).toBe(true);
  }
  const down = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
  tab.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  tab.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  await settle();
  expect(tab.isConnected).toBe(false);
  expect(document.querySelectorAll('[data-panel-kind="search"]')).toHaveLength(1);
});
it("повторное действие открывает закрытую панель; испорченная раскладка не мешает запуску", async () => {
  localStorage.setItem(layoutKey(project.path), "{broken");
  component = mount(Workspace, { target: document.body }); flushSync();
  expect(app.toast?.text).toContain("Раскладка повреждена");
  app.openIndexing(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="indexing"]')).not.toBeNull();
  // Закрытие штатной кнопкой Dockview, затем тот же вызов из трея/уведомления.
  const tab = [...document.querySelectorAll('[role="tab"]')].find(t => t.textContent?.includes("Индексация"))!;
  tab.querySelector<HTMLElement>('.dv-default-tab-action')!.click(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="indexing"]')).toBeNull();
  app.openIndexing(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="indexing"]')).not.toBeNull();
});
it("смена проекта убирает документы предыдущего проекта", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "Первый проект", missing: false }; flushSync(); await settle();
  const next = { ...project, path: "C:/Б", name: "Б" }; app.projects = [project, next];
  app.viewer = null; app.current = next.path; flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="document"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Первый проект");
});
it("поздний read закрытого документа не возвращает его содержимое", async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(call).mockImplementation(() => new Promise(done => resolve = done));
  component = mount(WorkspaceDocument, { target: document.body, props: { project: project.path, hit: hit("docs/a.md") } }); flushSync();
  await unmount(component); component = undefined;
  resolve({ title: "А", text: "Поздний текст" }); await settle();
  expect(document.body.textContent).not.toContain("Поздний текст");
});
const openFromMenu = async (title: string) => {
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === "Панели ▾")!.click(); flushSync();
  [...document.querySelectorAll<HTMLButtonElement>('.menu button')].find(b => b.textContent === title)!.click(); flushSync(); await settle();
};
it("настройки — отдельный экран, а не вкладка; вкладка «Логи» настроек остаётся в настройках, панель логов — из меню", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.openTopics(); flushSync(); await settle();
  app.openSettings(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="settings"]')).toBeNull();
  expect(document.querySelector('[data-panel-kind="topics"]')).not.toBeNull();
  app.openSettings("logs"); flushSync(); await settle();
  expect(app.view).toBe("settings");
  expect(document.querySelector('[data-panel-kind="logs"]')).toBeNull();
  app.openSearch(); flushSync(); await settle();
  await openFromMenu("Логи");
  expect(document.querySelector('.workspace')?.getAttribute('data-active-panel')).toBe("logs");
});
it("закрытые настройки оставляют прежнюю вкладку, «К поиску» переходит на поиск", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.openTopics(); flushSync(); await settle();
  const active = () => document.querySelector('.workspace')?.getAttribute('data-active-panel');
  app.openSettings(); flushSync(); await settle();
  app.closeSettings(); flushSync(); await settle();
  expect(app.view).toBe("main");
  expect(active()).toBe("topics");
  app.openSettings(); flushSync(); await settle();
  app.openSearch(); flushSync(); await settle();
  expect(active()).toBe("search");
});
it("стрелки и End переключают вкладки без сброса запроса и области", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.query = "контракт"; app.selected = new Set(["manual"]);
  await openFromMenu("Логи");
  const search = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => t.textContent?.includes("Поиск"))!;
  const logs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => t.textContent?.includes("Логи"))!;
  search.focus(); search.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); flushSync();
  expect(document.activeElement).toBe(logs);
  expect(document.querySelector('.workspace')?.getAttribute('data-active-panel')).toBe("logs");
  logs.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); flushSync();
  expect(document.activeElement).toBe(search);
  expect(document.querySelector('.workspace')?.getAttribute('data-active-panel')).toBe("search");
  expect(app.query).toBe("контракт"); expect([...app.selected]).toEqual(["manual"]);
});
it("перенос документной вкладки сохраняет тот же DOM, исходник и скрытую структуру", async () => {
  component = mount(Workspace, { target: document.body }); flushSync();
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А\n\nТекст", missing: false }; flushSync(); await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Скрыть структуру"]')!.click(); flushSync();
  const source = document.querySelector('.document .cm-editor');
  zoneRects();
  await openFromMenu("Активную панель влево");
  expect(columns()).toEqual([["search", documentId("docs/a.md")]]);
  expect(document.querySelector('.document .cm-editor')).toBe(source);
  expect(document.querySelector('[title="Показать структуру"]')).not.toBeNull();
});
it("навигация и мини-граф — постоянная колонка, «Граф» открывает полный граф вкладкой", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  expect([...document.querySelectorAll('[role="tab"]')].some(t => t.textContent?.includes("Навигация"))).toBe(false);
  expect(document.querySelector('.dock aside')).toBeNull();
  expect(document.querySelector('.column aside')).not.toBeNull();
  expect(document.querySelector('.column .mini-graph')).not.toBeNull();
  document.querySelector<HTMLElement>('.column aside')!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); flushSync();
  [...document.querySelectorAll<HTMLButtonElement>('nav button')].find(b => b.textContent === "Граф")!.click(); flushSync(); await settle();
  expect(document.querySelector('.workspace')?.getAttribute('data-active-panel')).toBe("graph");
  expect(document.querySelector('.dock [data-panel-kind="graph"]')).not.toBeNull();
  expect(document.querySelector('.column .mini-graph')).not.toBeNull();
});
it("правая зона появляется с документом и исчезает после закрытия", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const saved = () => JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(saved().layout.grid.root.data).toHaveLength(1);
  app.viewer = { hit: hit("docs/a.md"), title: "А", text: "# А", missing: false }; flushSync(); await settle();
  const layout = saved().layout;
  const groupOf = (id: string) => (function find(node: any): string | undefined { return node.type === "leaf" ? (node.data.views.includes(id) ? node.data.id : undefined) : node.data.map(find).find(Boolean); })(layout.grid.root);
  expect(groupOf(documentId("docs/a.md"))).toBeDefined();
  expect(groupOf(documentId("docs/a.md"))).not.toBe(groupOf("search"));
  const tab = document.querySelector('[data-workspace-panel="document:docs/a.md"]')!.closest('[role="tab"]')!;
  tab.querySelector<HTMLElement>('.dv-default-tab-action')!.click(); flushSync(); await settle();
  expect(saved().layout.grid.root.data).toHaveLength(1);
});
it("вхождение текста сохраняет столбец и длину через панель до CodeMirror", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.viewer = {hit:{path:'docs/точный.md',title:'Точный диапазон',first_line:2,last_line:2,column:4,length:6},title:'Точный диапазон',text:'# Тема\n😀 Привет мир\n',missing:false};
  flushSync(); await settle(); await settle();
  const panel=document.querySelector('section[data-document-path="docs/точный.md"]');
  expect(panel?.querySelector('.cm-hit')?.textContent).toBe('Привет');
  const layout=JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(layout.layout.panels[documentId('docs/точный.md')].params.hit).toMatchObject({column:4,length:6});
});
it("иконка сброса очищает область и сохраняет фильтр документов", async () => {
  app.selected = new Set(["manual"]); app.filter = "руководство";
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  document.querySelector<HTMLButtonElement>('[aria-label="Сбросить область поиска"]')!.click(); flushSync();
  expect(app.selected.size).toBe(0);
  expect(app.filter).toBe("руководство");
  expect(document.querySelector('.dock .statusbar')).toBeNull();
  expect(document.querySelector('.column .statusbar')).not.toBeNull();
});

it("сброс раскладки: отмена сохраняет конфликт и зоны, подтверждение возвращает один центр", async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.viewer = { hit: hit('docs/a.md'), title: 'А', text: '# А', missing: false }; flushSync(); await settle();
  const buffer = editors.get(project.path, 'docs/a.md')!;
  buffer.edit('# Мой текст'); buffer.status = 'conflict'; buffer.diskRevision = 'диск'; buffer.message = 'Конфликт'; flushSync();
  const source = document.querySelector('.cm-editor');
  const before = localStorage.getItem(layoutKey(project.path));
  await openFromMenu('Сбросить раскладку');
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === 'Вернуться')!.click(); await settle();
  expect(localStorage.getItem(layoutKey(project.path))).toBe(before);
  expect(document.querySelector('.cm-editor')).toBe(source); expect(buffer.text).toBe('# Мой текст');
  await openFromMenu('Сбросить раскладку');
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === 'Закрыть без записи')!.click(); await settle();
  expect(document.querySelector('.document')).toBeNull();
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(Object.values(saved.zones.roles)).toEqual(['center']);
});
it.each([false, true])("проект хранит свою ширину отдельно; v2 остаётся, ошибка записи v3=%s", async (failWrite) => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const value = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  await unmount(component); component = undefined;
  value.version = 2; delete value.zones;
  value.layout.grid.width = 1200; value.layout.grid.orientation = 'HORIZONTAL';
  value.layout.grid.root.data[0].size = 670;
  value.layout.grid.root.data.push({type:'leaf',size:530,data:{id:'old-right',views:[]}});
  const oldKey = `bars-workspace-v2:${project.path}`, old = JSON.stringify(value);
  localStorage.setItem(oldKey, old); localStorage.removeItem(layoutKey(project.path));
  if (failWrite) {
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === layoutKey(project.path)) throw new DOMException('Нет места', 'QuotaExceededError');
      set.call(this, key, value);
    });
  }
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  if (failWrite) {
    expect(localStorage.getItem(layoutKey(project.path))).toBeNull();
    expect(localStorage.getItem(oldKey)).toBe(old); expect(app.toast?.text).toContain('Не удалось сохранить раскладку');
    expect(document.querySelector('[data-panel-kind="search"]')).not.toBeNull(); return;
  }
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(saved.version).toBe(3); expect(saved.zones.rightWidth).toBe(530);
  expect(Object.values(saved.zones.roles)).toEqual(['center']); expect(localStorage.getItem(oldKey)).toBe(old);
  const next = {...project,path:'C:/Б',name:'Б'}; app.projects=[project,next]; app.current=next.path; flushSync(); await settle();
  expect(JSON.parse(localStorage.getItem(layoutKey(next.path))!).zones.rightWidth).toBeUndefined();
  app.current=project.path; flushSync(); await settle();
  expect(JSON.parse(localStorage.getItem(layoutKey(project.path))!).zones.rightWidth).toBe(530);
});

const tabs = () => Object.values(JSON.parse(localStorage.getItem(layoutKey(project.path))!).layout.panels)
  .filter((p: any) => p.params?.kind === "document").map((p: any) => `${p.params.project === project.path ? "main" : "copy"}:${p.params.hit.path}`).sort();
const openDoc = async (path: string, wt?: string, patch: { missing?: boolean; fromSearch?: boolean } = {}) => {
  app.viewer = { hit: { ...hit(path), ...(wt ? { wt } : {}), ...(patch.fromSearch ? { fromSearch: true } : {}) }, title: path, text: patch.missing ? "" : "# А", missing: !!patch.missing };
  flushSync(); await settle();
};
const answerRead = (title: string) => vi.mocked(call).mockImplementation(async method => method === "read" ? { title, text: "Текст" } : new Promise(() => {}));

it("перенос и удаление в основном checkout не трогают вкладку копии worktree", async () => {
  answerRead("Новый");
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md"); await openDoc("docs/a.md", "ветка");
  await moved.accept({ project: project.path, from: "docs/a.md", to: "docs/new.md" }); flushSync(); await settle();
  expect(tabs()).toEqual(["copy:docs/a.md", "main:docs/new.md"]);
  moved.trashed(project.path, "docs/new.md"); flushSync(); await settle();
  expect(tabs()).toEqual(["copy:docs/a.md"]);
});
it("«Закрыть вкладку» у отсутствующего документа worktree закрывает его, а не одноимённый основной", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/gone.md"); await openDoc("docs/gone.md", "ветка", { missing: true });
  const copy = [...document.querySelectorAll('section[data-document-path="docs/gone.md"]')].find(s => s.querySelector('[data-testid="worktree-tag"]'))!;
  [...copy.querySelectorAll("button")].find(b => b.textContent === "Закрыть вкладку")!.click(); flushSync(); await settle();
  expect(tabs()).toEqual(["main:docs/gone.md"]);
});
it("после переименования подпись вкладки получает новое название и сохраняется в раскладке", async () => {
  answerRead("new.md");
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md");
  await moved.accept({ project: project.path, from: "docs/a.md", to: "docs/new.md" }); flushSync(); await settle();
  expect(document.querySelector('[data-workspace-panel="document:docs/a.md"]')?.textContent).toContain("new.md");
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(saved.layout.panels[documentId("docs/new.md")].title).toBe("new.md");
});
it("переход по «Не записано» не меняет название открытой вкладки на путь файла", async () => {
  answerRead("Руководство");
  app.tree = [{ path: ".", name: ".", label: "(корень)", kind: "module", chunks: 1, children: [
    { path: "a.md", name: "a.md", label: "a.md", kind: "file", chunks: 1, children: [], documentPath: "docs/a.md", title: "Руководство" },
  ] }];
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await app.openDocument(hit("docs/a.md")); flushSync(); await settle();
  const buffer = editors.get(project.path, "docs/a.md")!;
  buffer.edit("моя");
  app.openSearchUnsaved("docs/a.md"); flushSync(); await settle();
  expect(document.querySelector('[data-workspace-panel="document:docs/a.md"]')?.textContent).toContain("Руководство");
  const saved = JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  expect(saved.layout.panels[documentId("docs/a.md")].title).toBe("Руководство");
  editors.discard(buffer);
});
it("результат из worktree получает фокус на своей вкладке, а не на одноимённой основной", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md"); await openDoc("docs/a.md", "ветка", { fromSearch: true });
  const focused = document.activeElement as HTMLElement;
  expect(focused.tagName).toBe("HEADER");
  expect(focused.closest("section")!.querySelector('[data-testid="worktree-tag"]')).not.toBeNull();
});
it("диалог несохранённого называет копию worktree отдельно от основного документа", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md"); await openDoc("docs/a.md", "ветка");
  const buffers = [editors.get(project.path, "docs/a.md")!, editors.get(viewKey(project.path, "ветка"), "docs/a.md")!];
  for (const buffer of buffers) { buffer.edit("моя"); buffer.status = "conflict"; buffer.diskRevision = "внешняя"; }
  await openFromMenu('Сбросить раскладку');
  const items = [...document.querySelectorAll('[role="alertdialog"] li')].map(li => li.textContent!);
  expect(items).toHaveLength(2);
  expect(items.filter(text => text.includes("worktree · ветка"))).toHaveLength(1);
  [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(b => b.textContent === 'Вернуться')!.click(); await settle();
  buffers.forEach(buffer => editors.discard(buffer));
});

/** jsdom раскладку не считает: наблюдатели запоминаются, а срабатывают по вызову из теста. */
function fakeResizeObservers() {
  // У одного элемента остаётся последний наблюдатель: окно подписывается позже Dockview.
  const observed = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { observed.set(target, this.callback); }
    unobserve() {}
    disconnect() {}
  });
  return (target: Element, width = 0, height = 0) => observed.get(target)!([{ target, contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
}
const activePanel = () => document.querySelector(".workspace")!.getAttribute("data-active-panel");
const navButton = (title: string) => [...document.querySelectorAll<HTMLButtonElement>("nav button")].find(b => b.textContent === title)!;

it("после выбора по Ctrl+O фокус на заголовке вкладки; повторный выбор не уводит фокус из неё", async () => {
  answerRead("Б");
  app.docsRoot = "docs";
  app.tree = buildTree(["a", "b"].map(name => ({ path: `docs/${name}.md`, module: ".", title: name, chunks: 1 })), "docs");
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md");
  const section = (path: string) => document.querySelector<HTMLElement>(`section[data-document-path="${path}"]`)!;
  const choose = async (path: string) => {
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyO", key: "щ", ctrlKey: true, bubbles: true, cancelable: true })); flushSync(); await settle();
    const query = document.querySelector<HTMLInputElement>('dialog[aria-label="Открыть документ"] input')!;
    query.value = path; query.dispatchEvent(new Event("input", { bubbles: true })); flushSync();
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); flushSync(); await settle(); await settle();
  };
  section("docs/a.md").querySelector<HTMLElement>('[aria-label="Исходник / рендер"]')!.focus();
  await choose("docs/b.md");
  expect(document.activeElement).toBe(section("docs/b.md").querySelector("header"));
  const eye = section("docs/b.md").querySelector<HTMLElement>('[aria-label="Исходник / рендер"]')!;
  eye.focus();
  await choose("docs/b.md");
  expect(document.activeElement).toBe(eye);
});

it("изменение размера окна не меняет ширину правой зоны, и открытие второго документа её не двигает", async () => {
  const resize = fakeResizeObservers();
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  const host = document.querySelector(".dock")!;
  const saved = () => JSON.parse(localStorage.getItem(layoutKey(project.path))!);
  const right = () => saved().layout.grid.root.data.at(-1).size;
  resize(host, 1000, 700); await settle();
  await openDoc("docs/a.md");
  expect(right()).toBe(400);
  resize(host, 1900, 900); await settle();
  expect(saved().layout.grid.width).toBe(1900);
  expect(right()).toBe(400);
  await openDoc("docs/b.md");
  expect(right()).toBe(400);
  // Скрытое окно сообщает нулевой размер: зоны не трогаются.
  resize(host, 0, 0); await settle();
  expect(saved().layout.grid.width).toBe(1900);
  expect(saved().zones.rightWidth).toBe(400);
});

it("суженная полоса вкладок показывает активную вкладку и не спорит с ручной прокруткой", async () => {
  const resize = fakeResizeObservers();
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md"); await openDoc("docs/b.md");
  const list = document.querySelector<HTMLElement>('[data-workspace-panel="document:docs/b.md"]')!.closest<HTMLElement>(".dv-tabs-container")!;
  const tab = list.querySelector<HTMLElement>(".dv-active-tab")!;
  let width = 400, scrolled = 0;
  Object.defineProperty(list, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(list, "scrollLeft", { configurable: true, get: () => scrolled, set: (value: number) => { scrolled = value; } });
  Object.defineProperty(tab, "offsetLeft", { configurable: true, get: () => 500 });
  Object.defineProperty(tab, "offsetWidth", { configurable: true, get: () => 140 });
  // Первое наблюдение — восстановленная раскладка: полоса стоит в начале.
  resize(list); expect(scrolled).toBe(240);
  // Появился счётчик скрытых вкладок.
  width = 362; resize(list); expect(scrolled).toBe(278);
  // Пользователь отлистал полосу: колебание ширины и даже заметное сужение её не возвращают.
  scrolled = 0; width = 360; resize(list); expect(scrolled).toBe(0);
  width = 300; resize(list); expect(scrolled).toBe(0);
  // Вкладку переключили без изменения ширины: отлистанную от новой вкладки полосу колебание тоже не трогает.
  await openDoc("docs/a.md");
  const other = list.querySelector<HTMLElement>(".dv-active-tab")!;
  expect(other).not.toBe(tab);
  Object.defineProperty(other, "offsetLeft", { configurable: true, get: () => 0 });
  Object.defineProperty(other, "offsetWidth", { configurable: true, get: () => 140 });
  scrolled = 500; width = 298; resize(list); expect(scrolled).toBe(500);
});

it("«Документы» возвращает к читаемому документу, а после его закрытия — к оставшемуся", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md"); await openDoc("docs/b.md"); await openDoc("docs/c.md");
  const tab = (path: string) => document.querySelector<HTMLElement>(`[data-workspace-panel="document:${path}"]`)!.closest<HTMLElement>('[role="tab"]')!;
  tab("docs/c.md").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); flushSync();
  expect(activePanel()).toBe(documentId("docs/a.md"));
  navButton("Поиск").click(); flushSync(); await settle();
  expect(activePanel()).toBe("search");
  navButton("Документы").click(); flushSync(); await settle();
  expect(activePanel()).toBe(documentId("docs/a.md"));
  tab("docs/a.md").querySelector<HTMLElement>(".dv-default-tab-action")!.click(); flushSync(); await settle();
  navButton("Поиск").click(); flushSync(); await settle();
  navButton("Документы").click(); flushSync(); await settle();
  expect([documentId("docs/b.md"), documentId("docs/c.md")]).toContain(activePanel());
});

it("меню «Панели» переносит фокус на открытую вкладку, а после перемещения — на кнопку меню", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openFromMenu("Логи");
  expect(document.activeElement?.getAttribute("role")).toBe("tab");
  expect(document.activeElement?.textContent).toContain("Логи");
  await openFromMenu("Активную панель влево");
  expect(document.activeElement).toBe(navButton("Панели ▾"));
});

it("крестик внутри «Аудитов» закрывает вкладку и оставляет фокус на активной вкладке", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.openAudits(); flushSync(); await settle();
  const cross = document.querySelector<HTMLButtonElement>('[aria-label="Закрыть «Аудиты»"]')!;
  cross.focus(); cross.click(); flushSync(); await settle();
  expect(document.querySelector('[data-panel-kind="audits"]')).toBeNull();
  expect(document.activeElement?.getAttribute("role")).toBe("tab");
  expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
});

/** jsdom раскладку не считает: группа с документом стоит справа, остальные — в центре. */
function zoneRects() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const group = this.classList.contains("dv-groupview");
    const left = group && this.querySelector('[data-workspace-panel^="document:"]') ? 600 : 0;
    const width = group ? (left ? 400 : 600) : 0, height = group ? 700 : 0;
    return { left, right: left + width, top: 0, bottom: height, width, height, x: left, y: 0 } as DOMRect;
  });
}
/** Вкладки по колонкам сохранённой раскладки, слева направо. */
const columns = () => JSON.parse(localStorage.getItem(layoutKey(project.path))!).layout.grid.root.data.map((node: any) => node.data.views as string[]);

it("«влево» из единственной группы с двумя вкладками делит её и ставит активную левее", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openFromMenu("Логи");
  await openFromMenu("Активную панель влево");
  expect(columns()).toEqual([["logs"], ["search"]]);
});

it("из правой зоны «вправо» переносить некуда и колонка не появляется, «влево» переносит вкладку в центр", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md");
  zoneRects();
  await openFromMenu("Активную панель вправо");
  expect(columns()).toEqual([["search"], [documentId("docs/a.md")]]);
  expect(app.toast?.text).toContain("переносить некуда");
  await openFromMenu("Активную панель влево");
  expect(columns()).toEqual([["search", documentId("docs/a.md")]]);
});

it("«вправо» из центра переносит вкладку в открытую правую зону, а из двух вкладок зоны делит её вправо", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  await openDoc("docs/a.md");
  await openFromMenu("Логи");
  zoneRects();
  await openFromMenu("Активную панель вправо");
  expect(columns()).toEqual([["search"], [documentId("docs/a.md"), "logs"]]);
  await openFromMenu("Активную панель вправо");
  expect(columns()).toEqual([["search"], [documentId("docs/a.md")], ["logs"]]);
});

it("цветная точка вкладки следует за переносом документа в папку без цвета", async () => {
  answerRead("А");
  app.docsRoot = "docs";
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  appearance.data = { folders: { manual: { color: "red", icon: null } }, documents: {} };
  await openDoc("docs/manual/a.md");
  const dot = () => document.querySelector<HTMLElement>('[role="tab"] .tab-color')!;
  expect(dot().hidden).toBe(false);
  await moved.accept({ project: project.path, from: "docs/manual/a.md", to: "docs/a.md" }); flushSync(); await settle();
  expect(dot().hidden).toBe(true);
  appearance.data = emptyAppearance();
});

it("вкладка из выдачи предлагает «Обновить выдачу», а признак выдачи и слова запроса не пишутся в раскладку", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.viewer = { hit: { ...hit("docs/gone.md"), fromSearch: true, terms: { words: ["ранжирование"], phrases: [] } }, title: "Удалён", text: "", missing: true };
  flushSync(); await settle();
  const section = document.querySelector('section[data-document-path="docs/gone.md"]')!;
  expect([...section.querySelectorAll("button")].map(b => b.textContent)).toContain("Обновить выдачу");
  const saved = localStorage.getItem(layoutKey(project.path))!;
  expect(saved).not.toContain("fromSearch");
  expect(saved).not.toContain("ранжирование");
});

it("слова запроса подсвечены в отрисованном разделе вкладки", async () => {
  component = mount(Workspace, { target: document.body }); flushSync(); await settle();
  app.viewer = { hit: { ...hit("docs/a.md"), first_line: 1, last_line: 1, fromSearch: true, terms: { words: ["rerank"], phrases: [] } }, title: "А", text: "Здесь rerank включён", missing: false };
  flushSync(); await settle();
  const section = document.querySelector<HTMLElement>('section[data-document-path="docs/a.md"]')!;
  section.querySelector<HTMLButtonElement>('[aria-label="Исходник / рендер"]')!.click(); flushSync(); await settle(); await settle();
  expect(section.querySelector("#hit mark")?.textContent).toBe("rerank");
  editors.discard(editors.get(project.path, "docs/a.md")!);
});
