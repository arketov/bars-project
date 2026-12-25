<script lang="ts">
  import { onMount, mount, unmount, untrack, tick } from "svelte";
  import { appearance } from "./appearance.svelte";
  import { colorVar, documentColor, keyOf } from "./appearance";
  import { relativeToDocs } from "./tree";
  import { splitView, viewKey } from "./view-key";
  import { createDockview, DefaultTab, themeLight, themeDark, type DockviewApi, type IDockviewPanel } from "dockview-core";
  import "dockview/dist/styles/dockview.css";
  import { app, type ViewedDocument } from "./app.svelte";
  import { theme } from "./theme.svelte";
  import WorkspacePanel from "./WorkspacePanel.svelte";
  import SidebarStatus from "./SidebarStatus.svelte";
  import Sidebar from "./Sidebar.svelte";
  import SearchSurface from "./SearchSurface.svelte";
  import GlobalSearch from "./GlobalSearch.svelte";
  import MiniGraph from "./MiniGraph.svelte";
  import Icon from "./Icon.svelte";
  import { decodeLayout, defaultLayout, defaultSidebar, documentId, encodeLayout, WorkspaceZones, layoutKey, legacyLayoutKey, panelTitles, type MoveSide, type PanelKind, type PanelParams } from "./workspace-layout";
  import { messages } from "./workspace-messages";
  import CommandPalette from './CommandPalette.svelte';
  import { workspaceCommands } from './workspace-commands';
  import { keybindings } from './keybindings.svelte';
  import UnsavedDialog from './UnsavedDialog.svelte';
  import { confirmClose, confirmProjectLeave, startFlushListener } from './unsaved.svelte';
  import { moved, movedPath } from './moved.svelte';
  import { treeState } from './tree-state.svelte';

  let host: HTMLDivElement, api: DockviewApi;
  let zones: WorkspaceZones;
  let ready = $state(false), menu = $state(false), active = $state("search");
  let menuBox: HTMLDivElement, menuButton: HTMLButtonElement;
  $effect(() => { app.activePanel = active; });
  let globalSearch: GlobalSearch, parking: HTMLDivElement, searchSurface: HTMLDivElement, navigationSurface: HTMLDivElement;
  let column: HTMLDivElement;
  let globalOpen = false;
  /** Вкладка документа, который читали последним: на неё возвращает кнопка «Документы» узкого окна. */
  let lastDocument = "";
  let palette: CommandPalette;
  let commands: ReturnType<typeof workspaceCommands> | undefined;
  let resizing = $state<{ id: string; width: number; height: number } | null>(null);
  let resizeControl = $state<HTMLDivElement>(null!);
  // Постоянная левая колонка: навигация, мини-граф, статус (OQ-117).
  let sidebar = $state({ ...defaultSidebar });
  const clampWidth = (width: number) => Math.round(Math.max(220, Math.min(width, Math.max(220, window.innerWidth - 420))));
  const clampGraph = (height: number) => Math.round(Math.max(80, Math.min(height, Math.max(80, (column?.clientHeight ?? 600) - 38 - 160))));
  function dragSplit(kind: "width" | "graph", event: PointerEvent) {
    if (event.button !== 0) return;
    const handle = event.currentTarget as HTMLElement;
    event.preventDefault();
    try { handle.setPointerCapture(event.pointerId); } catch { /* указатель уже отпущен */ }
    const start = { x: event.clientX, y: event.clientY, width: sidebar.width, graph: sidebar.graph };
    const move = (e: PointerEvent) => {
      if (kind === "width") sidebar.width = clampWidth(start.width + e.clientX - start.x);
      else sidebar.graph = clampGraph(start.graph - (e.clientY - start.y));
    };
    const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up); persist(); };
    handle.addEventListener("pointermove", move); handle.addEventListener("pointerup", up); handle.addEventListener("pointercancel", up);
  }
  function splitKey(kind: "width" | "graph", event: KeyboardEvent) {
    const step: Record<string, number> = kind === "width" ? { ArrowLeft: -20, ArrowRight: 20 } : { ArrowUp: 20, ArrowDown: -20 };
    const delta = step[event.key]; if (!delta) return;
    event.preventDefault();
    if (kind === "width") sidebar.width = clampWidth(sidebar.width + delta); else sidebar.graph = clampGraph(sidebar.graph + delta);
    persist();
  }
  function resizeGroup(id: string) {
    const panel = api.getPanel(id); if (!panel) return;
    const rect = panel.group.element.getBoundingClientRect();
    resizing = { id, width: rect.width, height: rect.height };
    void tick().then(() => resizeControl.focus());
  }
  function resizeKey(event: KeyboardEvent) {
    if (!resizing) return;
    const panel = api.getPanel(resizing.id); if (!panel) { resizing = null; return; }
    if (event.key === 'Escape') { event.preventDefault(); panel.group.api.setSize({ width: resizing.width, height: resizing.height }); resizing = null; panel.group.element.focus(); return; }
    if (event.key === 'Enter') { event.preventDefault(); resizing = null; panel.group.element.focus(); return; }
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const rect = panel.group.element.getBoundingClientRect();
    panel.group.api.setSize(event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? { width: Math.max(220, rect.width + (event.key === 'ArrowRight' ? 20 : -20)) } : { height: Math.max(120, rect.height + (event.key === 'ArrowDown' ? 20 : -20)) });
  }
  const destinations = new Map<string, HTMLElement>();
  const surfaceOf = (kind: string) => kind === "search" ? searchSurface : navigationSurface;
  function placeSurfaces() {
    for (const kind of ["search", "navigation"] as const) {
      const surface = surfaceOf(kind);
      if (surface) (destinations.get(kind) ?? parking).append(surface);
    }
  }
  function attach(target: HTMLElement, kind: string) {
    destinations.set(kind, target);
    const surface = surfaceOf(kind);
    if (!globalOpen && surface) target.append(surface);
    return { destroy() {
      if (destinations.get(kind) !== target) return;
      destinations.delete(kind);
      const surface = surfaceOf(kind);
      if (!globalOpen && surface) parking.append(surface);
    } };
  }
  function globalChanged(opened: boolean) {
    globalOpen = opened;
    if (!opened) placeSurfaces();
  }
  let current: string | null = null, restoring = false;
  let incoming: ViewedDocument | undefined;
  let presented: ViewedDocument | null = null;
  let storageError = false;
  let previousView = "main", previousTab = "models", previousNavigation = 0;
  let previousTopics = 0, previousAudits = 0;
  type PanelModel = { params: PanelParams; initial?: ViewedDocument; foreground: boolean; attach: typeof attach };
  const models = new Map<string, PanelModel>();
  let foreground = "search", documents = $state<{ id: string; title: string }[]>([]);
  function refreshPanels() {
    app.indexingOpen = !!api.getPanel("indexing");
    documents = api.panels.filter(p => p.params?.kind === "document").map(p => ({ id: p.id, title: p.title ?? p.id }));
    if (!api.getPanel(foreground)) foreground = api.getPanel("search") ? "search" : api.panels[0]?.id ?? "";
    models.forEach((model, id) => { model.foreground = id === foreground; });
    watchStrips();
  }
  // Полосы вкладок: активная вкладка и ширина полосы, при которых её в последний раз показывали.
  const strips = new Map<HTMLElement, { tab: HTMLElement | null; width: number }>();
  let stripObserver: ResizeObserver | undefined;
  // Счётчик скрытых вкладок появляется уже после прокрутки Dockview и сужает полосу, а после восстановления
  // раскладки полоса стоит в начале: в обоих случаях активная вкладка оставалась бы за краем.
  function revealActiveTab(list: HTMLElement) {
    const tab = list.querySelector<HTMLElement>(".dv-active-tab"), width = list.clientWidth, last = strips.get(list);
    if (!tab || !width || !last) return;
    const same = last.tab === tab;
    // Число в счётчике меняется при ручной прокрутке: колебание на пару пикселей прокрутку не трогает.
    if (same && Math.abs(width - last.width) < 8) return;
    strips.set(list, { tab, width });
    const left = tab.offsetLeft, right = left + tab.offsetWidth;
    // Вкладку, от которой пользователь отлистал полосу целиком, изменение ширины не возвращает.
    if (same && (right <= list.scrollLeft || left >= list.scrollLeft + width)) return;
    if (right > list.scrollLeft + width) list.scrollLeft = right - width;
    if (left < list.scrollLeft) list.scrollLeft = left;
  }
  function watchStrips() {
    if (!stripObserver) return;
    for (const list of strips.keys()) if (!list.isConnected) { stripObserver.unobserve(list); strips.delete(list); }
    for (const list of host.querySelectorAll<HTMLElement>(".dv-tabs-container")) {
      const entry = strips.get(list);
      if (!entry) { strips.set(list, { tab: null, width: 0 }); stripObserver.observe(list); }
      // Переключение вкладки ширину полосы не меняет и наблюдателя не будит: новая вкладка запоминается здесь.
      else if (entry.width && Math.abs(list.clientWidth - entry.width) < 8) entry.tab = list.querySelector<HTMLElement>(".dv-active-tab");
    }
  }
  function persist() {
    if (restoring || !api) return;
    try { localStorage.setItem(layoutKey(current), encodeLayout(api, sidebar, zones.state)); storageError = false; }
    catch { if (!storageError) app.flash("Не удалось сохранить раскладку", true); storageError = true; }
  }
  function showInTree(panel: IDockviewPanel | undefined) {
    const params = panel?.params as PanelParams | undefined;
    if (params?.kind !== "document" || !params.hit) return;
    const wt = splitView(params.project ?? "").wt;
    // Мини-граф есть только у основного checkout: документ worktree центром графа не становится.
    app.activeDocument = wt ? null : params.hit.path;
    treeState.shown = { id: panel!.id, wt, path: params.hit.path };
  }
  function restore(project: string | null) {
    globalSearch?.close(false);
    treeState.shown = null;
    restoring = true;
    current = project;
    try {
      const text = localStorage.getItem(layoutKey(project)) ?? localStorage.getItem(legacyLayoutKey(project));
      const stored = text ? decodeLayout(text, project) : null;
      if (stored) { api.fromJSON(stored.layout); zones.restore(stored.zones); sidebar = { width: clampWidth(stored.sidebar.width), graph: clampGraph(stored.sidebar.graph) }; }
      else { defaultLayout(api); zones.restore(); sidebar = { ...defaultSidebar }; }
    } catch {
      defaultLayout(api); zones.restore(); sidebar = { ...defaultSidebar };
      app.flash("Раскладка повреждена или устарела; восстановлена штатная", true);
    } finally {
      api.getPanel("settings")?.api.close(); // вкладка настроек из прежних раскладок
      zones.normalize(); zones.size();
      restoring = false; active = api.activePanel?.id ?? "";
      lastDocument = [api.activePanel, zones.group("right")?.activePanel].find(p => p?.params?.kind === "document")?.id ?? "";
      showInTree(api.activePanel);
    }
    persist();
  }
  function open(kind: Exclude<PanelKind, "document">) {
    if (kind === "settings") { menu = false; return; } // настройки — отдельный экран в App.svelte, не вкладка
    if (kind === "topics") app.topicsOpen = true;
    if (kind === "audits") app.auditsOpen = true;
    let panel = api.getPanel(kind);
    if (!panel) {
      // Новая служебная вкладка — в центре (Т-43, ISS-44), а не рядом с «Поиском», даже если он перенесён вправо.
      const target = zones.serviceGroup() ?? api.groups[0];
      panel = api.addPanel({ id: kind, component: "workspace", title: panelTitles[kind], params: { kind }, position: target ? { referenceGroup: target, direction: "within" } : undefined });
    }
    panel.api.setActive();
    menu = false;
  }
  function navigate(kind: Exclude<PanelKind, "document">) {
    if (kind === "indexing") app.openIndexing();
    else if (kind === "topics") app.openTopics();
    else if (kind === "audits") app.openAudits();
    else if (kind === "settings") app.openSettings();
    else open(kind);
  }
  // Пункт меню исчезает вместе с меню: фокус сначала уходит на «Панели», оттуда — в открытую панель.
  // Настройки — отдельный экран: при закрытии он вернёт фокус на эту кнопку.
  function pick(kind: Exclude<PanelKind, "document">) {
    menuButton.focus();
    navigate(kind);
    if (kind !== "settings") void tick().then(() => commands?.focus(kind));
  }
  /** Служебную вкладку закрывает кнопка внутри неё: фокус переходит на активную вкладку прежней группы, а не на body. */
  function closeService(kind: "topics" | "audits") {
    const panel = api.getPanel(kind);
    if (!panel) return;
    const group = panel.group;
    panel.api.close();
    void tick().then(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      (api.groups.includes(group) ? group : api.activeGroup)?.element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  }
  function documentPanel(doc: ViewedDocument) {
    if (!current) return;
    incoming = doc;
    // В раскладку попадает только адрес фрагмента; SearchHit может содержать текст документа.
    // Документ worktree — своя вкладка: `project` вкладки — ключ вида, id получает суффикс `:wt:имя`.
    const { path, title, first_line, last_line, column, length, wt, fromSearch, terms } = doc.hit;
    const viewProject = viewKey(current, wt);
    const baseId = wt ? `${documentId(path)}:wt:${wt}` : documentId(path), params: PanelParams = { kind: "document", project: viewProject, hit: { path, title, first_line, last_line, column, length, ...(wt ? { wt } : {}), ...(fromSearch ? { fromSearch } : {}), ...(terms ? { terms } : {}) } };
    let panel = api.panels.find(p => p.params?.kind === "document" && p.params?.hit?.path === path && p.params?.project === viewProject);
    if (panel) panel.api.updateParameters(params);
    else {
      let id = baseId, suffix = 0;
      while (api.getPanel(id)) id = `${baseId}:view:${++suffix}`;
      const target = zones.documentGroup();
      panel = api.addPanel({ id, component: "workspace", title: doc.title, params,
        position: { referenceGroup: target, direction: "within" } });
    }
    incoming = undefined;
    panel.api.setActive();
    // Уже активная вкладка не сообщает о смене, а подсветка могла быть снята.
    showInTree(panel);
    persist();
    return panel;
  }
  async function reset() {
    if (menu) menuButton.focus();
    menu = false;
    const project = current;
    if (project && !(await confirmProjectLeave(project))) return;
    if (project !== current) return;
    restoring = true; defaultLayout(api); zones.restore(); sidebar = { ...defaultSidebar }; restoring = false; persist(); menu = false;
  }
  /** В соседнюю группу с этой стороны; без соседа — новая группа из этой вкладки. */
  function move(side: MoveSide) {
    const panel = api.activePanel;
    if (panel) {
      const next = zones.neighbour(panel.group, side);
      if (next) panel.api.moveTo({ group: next, position: "center" });
      else if (panel.group.panels.length > 1) panel.api.moveTo({ group: panel.group, position: side });
      else app.flash("В эту сторону переносить некуда");
    }
    menu = false;
    menuButton.focus();
  }
  // Реактивный мост старых действий в панели. Сами панели не зависят от app.view.
  $effect(() => {
    const project = app.current;
    if (ready) untrack(() => { if (project !== current) { persist(); restore(project); } });
  });
  $effect(() => {
    const view = app.view, tab = app.settingsTab, navigation = app.navigationVersion;
    if (ready) untrack(() => {
      if (view !== previousView || tab !== previousTab || navigation !== previousNavigation) {
        const presentingDocument = app.viewer && app.viewer !== presented;
        const settingsClosed = previousView === "settings" && view === "main" && app.keepPanel;
        previousView = view; previousTab = tab; previousNavigation = navigation;
        if (!presentingDocument && !settingsClosed) {
          globalSearch?.close(false);
          open(view === "main" ? "search" : view === "settings" ? "settings" : view);
        }
      }
    });
  });
  $effect(() => { const doc = app.viewer; if (ready && doc) untrack(() => {
    presented = doc;
    // Открытие из выдачи или по `Ctrl+O` убирает из виду элемент с фокусом: фокус получает заголовок документа.
    const focus = globalOpen || !!doc.hit.fromSearch || !!doc.hit.focus;
    if (globalOpen) globalSearch.close(false);
    const panel = documentPanel(doc);
    if (focus) void tick().then(() => {
      const content = panel?.view.content.element;
      // Повторный выбор открытого документа: фокус уже внутри его вкладки и остаётся на месте.
      if (content?.contains(document.activeElement)) return;
      // Заголовок ищется в своей вкладке: путь не различает основной checkout и копию worktree.
      const target = content?.querySelector<HTMLElement>('section[data-document-path] > header');
      if (!target) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      // Новая вкладка Dockview скрыта, пока не расставлена в следующем кадре; фокус ставится повторно.
      if (document.activeElement !== target) requestAnimationFrame(() => target.focus({ preventScroll: true }));
    });
  }); });
  $effect(() => { const version = app.topicsVersion; if (ready) untrack(() => { if (version !== previousTopics) { previousTopics = version; if (app.topicsOpen) open("topics"); else closeService("topics"); } }); });
  $effect(() => { const version = app.auditsVersion; if (ready) untrack(() => { if (version !== previousAudits) { previousAudits = version; if (app.auditsOpen) open("audits"); else closeService("audits"); } }); });
  $effect(() => { const mode = theme.mode; if (ready) api.updateOptions({ theme: mode === "dark" ? themeDark : themeLight }); });
  $effect(() => { if (app.consentOpen || app.deletingProject) untrack(() => globalSearch?.close(false)); });
  $effect(() => { if (ready && app.models && !keybindings.available) untrack(() => { void keybindings.load(); }); });

  onMount(() => {
    let disposed = false, stopKeys: (() => void) | undefined;
    void keybindings.start().then(stop => { if (disposed) stop(); else stopKeys = stop; }).catch(error => { keybindings.error = String(error); });
    let stopFlush: (() => void) | undefined;
    void startFlushListener().then(stop => { if (disposed) stop(); else stopFlush = stop; }).catch(error => app.flash(String(error), true));
    api = createDockview(host, {
      theme: theme.mode === "dark" ? themeDark : themeLight, messages,
      defaultRenderer: "always", disableFloatingGroups: true,
      // HTML5 drag-and-drop в WebView2 перехватывает обработчик файлов Tauri (ISS-21).
      dndStrategy: "pointer",
      closeEmptyGroups: true,
      // 3.2.5: полосы 48 px и превью задаёт приложение; корневая полоса (без «center») не участвует.
      dropPositionResolver: { resolve: ({ x, y, width, height, zones: accepted, event }) => {
        // До 1100 px активная панель накрывает все группы: деление под ней не видно, переносит только полоса вкладок.
        if (!accepted.has("center") || !zones || window.innerWidth <= 1100) return null;
        const group = zones.groupAt(event.clientX, event.clientY);
        // Цель всего дока (разделители групп) шире группы, а клетки считаются от её размеров.
        if (!group || Math.abs(width - group.element.offsetWidth) > 2) return null;
        const position = zones.cell(group, x, y, width, height);
        if (position === "right") host.style.setProperty("--zone-preview", `${zones.previewWidth()}px`);
        return { position };
      } },
      defaultTabComponent: "workspace-tab",
      createTabComponent: () => {
        const tab = new DefaultTab();
        let stopDot: (() => void) | undefined;
        let renamed: { dispose(): void } | undefined;
        return { element: tab.element, init(params) {
          tab.init(params); tab.element.dataset.workspacePanel = params.api.id;
          // Вкладка служебной панели — цель без документа; у вкладки документа ниже вид «file».
          tab.element.dataset.menuKind = "panel-tab"; tab.element.dataset.menuPlace = "tab";
          // Средняя кнопка повторяет крестик, включая проверку правок и закрытие списка переполнения.
          tab.element.addEventListener("mousedown", event => {
            if (event.button === 1) event.preventDefault();
          });
          tab.element.addEventListener("auxclick", event => {
            if (event.button !== 1) return;
            event.preventDefault();
            tab.element.querySelector<HTMLElement>(".dv-default-tab-action")?.click();
          });
          if (params.params.kind !== "document") return;
          // Состояние, а не переменная: цветная точка ниже следует за переносом документа в другую папку.
          const opened: string = params.params.hit.path;
          let path = $state(opened);
          tab.element.title = opened;
          renamed = params.api.onDidParametersChange((next) => {
            const moved = (next as unknown as PanelParams).hit?.path;
            // Крестик и меню вкладки должны работать по новому пути, а не по тому, с которым вкладка создана.
            if (moved) { path = moved; tab.element.title = moved; tab.element.dataset.documentPath = moved; }
          });
          const tabView = splitView(String(params.params.project ?? ""));
          tab.element.dataset.documentPath = opened;
          if (tabView.wt) {
            // Пометка вкладки документа из worktree: сохраняется в файл рабочей копии.
            tab.element.dataset.worktree = tabView.wt;
            const mark = document.createElement("span");
            mark.className = "tab-wt"; mark.textContent = `worktree · ${tabView.wt}`;
            mark.title = mark.textContent; // длинное имя обрезается многоточием
            tab.element.prepend(mark);
          }
          // Меню файла (перенос, удаление, граф) работает по дереву основного checkout: у вкладки worktree оно служебное.
          if (!tabView.wt) { tab.element.dataset.menuKind = "file"; tab.element.dataset.menuPlace = "tab"; }
          // Т-38: цветная точка вкладки документа — цвет документа или его папки.
          const dot = document.createElement("span");
          dot.className = "tab-color"; dot.setAttribute("aria-hidden", "true");
          tab.element.prepend(dot);
          stopDot = $effect.root(() => { $effect(() => {
            const color = colorVar(documentColor(appearance.data, keyOf(relativeToDocs(path, app.docsRoot))));
            dot.style.background = color ?? ""; dot.hidden = !color;
          }); });
          // НФТ-5: вкладку с несохранёнными правками не закрываем молча; обычное закрытие Dockview отменяется.
          tab.element.querySelector(".dv-default-tab-action")?.addEventListener("click", (event) => {
            // DefaultTab учитывает defaultPrevented; всплытие нужно Dockview для закрытия списка.
            event.preventDefault();
            void confirmClose(String(params.params.project ?? app.current), path).then(ok => { if (ok) params.api.close(); });
          }, true);
        }, dispose() { stopDot?.(); renamed?.dispose(); tab.dispose(); } };
      },
      createComponent: () => {
        const element = document.createElement("div"); element.style.height = "100%";
        let component: ReturnType<typeof mount>;
        const model = $state<PanelModel>({ params: { kind: "search" }, foreground: false, attach });
        let id: string;
        return { element,
          init: ({ params, api: panel }) => { id = panel.id; element.addEventListener("bars:close-document", () => panel.close()); element.addEventListener("bars:document-title", event => { panel.setTitle((event as CustomEvent<string>).detail); persist(); }); models.set(id, model); model.params = params as unknown as PanelParams; model.initial = incoming; model.foreground = id === foreground; component = mount(WorkspacePanel, { target: element, props: { model } }); },
          update: ({ params }) => { model.params = params as unknown as PanelParams; model.initial = incoming; },
          dispose: () => { models.delete(id); if (component) void unmount(component); },
        };
      },
    });
    zones = new WorkspaceZones(api);
    restore(app.current);
    placeSurfaces();
    foreground = api.activePanel?.id ?? "search";
    stripObserver = new ResizeObserver(entries => { for (const entry of entries) revealActiveTab(entry.target as HTMLElement); });
    refreshPanels();
    // Изменение размера окна не даёт события раскладки: без этого правая зона растёт пропорционально
    // и возвращается к запомненной ширине скачком при следующем открытии документа.
    const hostObserver = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width), height = Math.round(entry.contentRect.height);
      if (!width || !height) return; // скрытое окно
      api.layout(width, height);
      zones.size();
      persist();
    });
    hostObserver.observe(host);
    let normalizing = false;
    const stopMoved = moved.subscribe(event => {
      if (event.project !== current) return;
      for (const panel of api.panels) {
        const params = panel.params as PanelParams;
        // Переименован файл основного checkout: копия worktree осталась на прежнем пути.
        if (params.kind !== "document" || !params.hit || splitView(params.project ?? "").wt) continue;
        const path = movedPath(params.hit.path, event.from, event.to);
        if (path !== params.hit.path) panel.api.updateParameters({ ...params, hit: { ...params.hit, path } });
      }
      if (app.activeDocument) app.activeDocument = movedPath(app.activeDocument, event.from, event.to);
      if (treeState.shown && !treeState.shown.wt) treeState.shown = { ...treeState.shown, path: movedPath(treeState.shown.path, event.from, event.to) };
      persist();
    });
    const stopTrashed = moved.subscribeTrashed(event => {
      if (event.project !== current) return;
      for (const panel of [...api.panels]) {
        const params = panel.params as PanelParams;
        if (params.kind === "document" && params.hit && !splitView(params.project ?? "").wt && event.closed.includes(params.hit.path)) panel.api.close();
      }
    });
    const subscriptions = [api.onDidRemoveGroup(group => { if (!restoring) zones.removed(group); }), api.onDidLayoutChange(() => {
      if (!restoring && !normalizing) {
        normalizing = true;
        try { zones.normalize(); zones.size(); } finally { normalizing = false; }
      }
      persist(); refreshPanels();
    }), api.onDidRemovePanel(panel => { if (treeState.shown?.id === panel.id) treeState.shown = null; if (!restoring && panel.id === "topics") app.topicsOpen = false; if (!restoring && panel.id === "audits") app.auditsOpen = false; }), api.onDidActivePanelChange(event => {
      const panel: IDockviewPanel | undefined = event.panel;
      active = panel?.id ?? "";
      if (panel) foreground = panel.id;
      if (!restoring) zones.activate();
      if (panel?.params?.kind === "document") lastDocument = panel.id;
      // Мини-граф показывает локальный граф активного документа; вкладка поиска или графа его не сбрасывает.
      showInTree(panel);
      refreshPanels();
    })];
    ready = true;
    void tick().then(() => { if (!disposed) commands = workspaceCommands({ api, host, open: navigate, search: () => globalSearch.open(), reset, palette, resize: resizeGroup }); });
    return () => { disposed = true; hostObserver.disconnect(); stripObserver?.disconnect(); stripObserver = undefined; strips.clear(); stopMoved(); stopTrashed(); stopKeys?.(); stopFlush?.(); commands?.dispose(); palette.close(false); globalSearch.close(false); ready = false; persist(); subscriptions.forEach(s => s.dispose()); api.dispose(); app.indexingOpen = false; };
  });
</script>

<!-- Меню «Панели» закрывается щелчком мимо него и по Escape, где бы ни был фокус. -->
<svelte:window
  onpointerdowncapture={(event) => { if (menu && !menuBox.contains(event.target as Node)) menu = false; }}
  onkeydown={(event) => { if (event.key === "Escape" && menu) { event.preventDefault(); menu = false; menuButton.focus(); } }}
/>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions: обработчик навигации дочерних ARIA-вкладок. -->
<div class="workspace" data-active-panel={active} onkeydown={(event) => {
  const tab = event.target instanceof HTMLElement ? event.target.closest('[role="tab"]') : null;
  if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = [...tab.closest('[role="tablist"]')!.querySelectorAll<HTMLElement>('[role="tab"]')];
  const index = tabs.indexOf(tab as HTMLElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  const id = tabs[next]?.querySelector<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
  if (id) api.getPanel(id)?.api.setActive();
  tabs[next]?.focus();
}} role="region" aria-label="Рабочая область">
  <nav aria-label="Панели рабочего окна">
    <div class="workspace-brand"><span class="logo">b</span><b>bars</b></div>
    <button class:active={active === "search"} onclick={() => { app.openSearch(); open("search"); }}>Поиск</button>
    <button class:active={active === "graph"} onclick={() => open("graph")}>Граф</button>
    {#if documents.length}<button class="narrow-documents" onclick={() => (api.getPanel(lastDocument) ?? api.getPanel(documents.at(-1)!.id))?.api.setActive()}>Документы</button>{/if}
    <div class="panels-menu" bind:this={menuBox}><button bind:this={menuButton} aria-expanded={menu} onclick={() => menu = !menu}>Панели ▾</button>
      {#if menu}<div class="menu">
        {#each Object.entries(panelTitles) as [kind, title]}<button onclick={() => pick(kind as Exclude<PanelKind, "document">)}>{title}</button>{/each}
        <hr />
        <button onclick={() => move("left")}>Активную панель влево</button><button onclick={() => move("right")}>Активную панель вправо</button>
        <button onclick={() => move("top")}>Активную панель вверх</button><button onclick={() => move("bottom")}>Активную панель вниз</button>
        <hr /><button onclick={() => commands?.execute('layout.reset')}>Сбросить раскладку</button>
      </div>{/if}
    </div>
    <button aria-label="Список действий" aria-keyshortcuts={keybindings.aria('commands.open')} title={`Список действий · ${keybindings.hint('commands.open')}`} onclick={() => commands?.show()}>Действия</button>
    <button class="global-launch" aria-label="Глобальный поиск" aria-keyshortcuts={keybindings.aria('search.open')} title={`Глобальный поиск · ${keybindings.hint('search.open')}`} onclick={() => commands?.execute('search.open')}><Icon name="search" size={16} /></button>
  </nav>
  <div class="body">
    <div class="column" bind:this={column} style:width={`${sidebar.width}px`} role="complementary" aria-label="Навигация">
      <div class="tree-host" use:attach={"navigation"}></div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex: фокусируемый separator — виджет ARIA. -->
      <div class="split split-graph" role="separator" aria-orientation="horizontal" aria-label="Высота мини-графа" aria-valuenow={sidebar.graph} aria-valuemin={80} tabindex="0" onpointerdown={(e) => dragSplit("graph", e)} onkeydown={(e) => splitKey("graph", e)}></div>
      <div class="mini-graph" style:height={`${sidebar.graph}px`}><MiniGraph /></div>
      <SidebarStatus />
    </div>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex: фокусируемый separator — виджет ARIA. -->
    <div class="split split-width" role="separator" aria-orientation="vertical" aria-label="Ширина навигации" aria-valuenow={sidebar.width} aria-valuemin={220} tabindex="0" onpointerdown={(e) => dragSplit("width", e)} onkeydown={(e) => splitKey("width", e)}></div>
    <div class="dock" bind:this={host}></div>
  </div>
</div>
<div hidden bind:this={parking}>
  <div class="shared-surface" bind:this={searchSurface}><SearchSurface /></div>
  <div class="shared-surface" bind:this={navigationSurface}><Sidebar /></div>
</div>
<GlobalSearch bind:this={globalSearch} search={() => searchSurface} tree={() => navigationSurface} changed={globalChanged} />
<CommandPalette bind:this={palette} />
<UnsavedDialog />
{#if resizing}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="resize-control" bind:this={resizeControl} role="dialog" aria-label="Размер группы" data-command-blocked="true" tabindex="0" onkeydown={resizeKey}>Стрелки — размер группы · Enter — принять · Escape — отменить <button onclick={() => resizing = null}>Готово</button></div>
{/if}

<style>
  .resize-control { position:fixed; bottom:14px; left:50%; transform:translateX(-50%); z-index:100; padding:10px; background:var(--panel); color:var(--text); border:1px solid var(--line); font-size:var(--fs-sm); }
  .workspace { position: fixed; inset: 0; overflow: hidden; display: flex; flex-direction: column; min-width: 0; }
  .shared-surface { display:flex; flex-direction:column; flex:1; width:100%; height:100%; min-width:0; min-height:0; }
  .shared-surface :global(main), .shared-surface :global(aside) { flex:1; width:100%; min-height:0; min-width:0; }
  nav .global-launch { margin-left:auto; display:flex; min-width:20px; min-height:20px; place-content:center; align-items:center; }
  nav { display: flex; align-items: center; gap: 12px; padding: 5px 12px; border-bottom: 1px solid var(--line); }
    .workspace-brand { display: flex; align-items: center; gap: 7px; margin-right: 12px; color: var(--text); font-size: var(--fs-md); }
    .logo { width: 24px; height: 24px; display: grid; place-items: center; border-radius: var(--r-sm); background: var(--accent); color: var(--on-accent); font-size: var(--fs-lg); font-weight: 800; }
  nav button { padding: 0; border: 0; background: transparent; color: var(--muted); font-size: var(--fs-sm); } nav button:hover, nav button.active { color: var(--accent-text); }
  .body { flex: 1; min-height: 0; display: flex; }
  .column { flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
  .tree-host { flex: 1; min-height: 0; display: flex; }
  .tree-host :global(aside) { border-right: 0; }
  .mini-graph { flex: none; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .split { flex: none; background: var(--line); touch-action: none; }
  .split:hover, .split:focus-visible { background: var(--accent); outline: none; }
  .split-graph { height: 1px; cursor: row-resize; position: relative; }
  .split-width { width: 1px; cursor: col-resize; position: relative; }
  /* Узкая линия, широкая зона захвата. */
  .split::after { content: ""; position: absolute; z-index: 5; }
  .split-graph::after { left: 0; right: 0; top: -3px; bottom: -3px; }
  .split-width::after { top: 0; bottom: 0; left: -3px; right: -3px; }
  .dock { flex: 1; min-height: 0; min-width: 0; }
  .panels-menu { position: relative; } .menu { position: absolute; top: 24px; left: 0; z-index: 50; min-width: 190px; padding: 5px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--panel); box-shadow: var(--shadow); }
  .menu button { display: block; width: 100%; padding: 4px 8px; text-align: left; } .menu button:hover { background: var(--accent-soft); }
  .dock :global(.tab-wt) { flex: none; max-width: 14ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: 6px; padding: 0 6px; border: 1px solid var(--accent); border-radius: var(--r-pill); background: var(--accent-soft); color: var(--accent-text); font-size: var(--fs-xs); line-height: 16px; align-self: center; }
  .dock :global(.tab-color) { width: 8px; height: 8px; border-radius: 50%; flex: none; margin-right: 6px; align-self: center; }
  .dock :global(.dockview-theme-light), .dock :global(.dockview-theme-dark) {
    --dv-background-color: var(--bg); --dv-group-view-background-color: var(--panel); --dv-tabs-and-actions-container-background-color: var(--panel-2);
    --dv-activegroup-visiblepanel-tab-background-color: var(--panel); --dv-activegroup-visiblepanel-tab-color: var(--accent-text);
    --dv-activegroup-hiddenpanel-tab-background-color: var(--panel-2); --dv-activegroup-hiddenpanel-tab-color: var(--muted);
    --dv-inactivegroup-visiblepanel-tab-background-color: var(--panel); --dv-inactivegroup-visiblepanel-tab-color: var(--text);
    --dv-inactivegroup-hiddenpanel-tab-background-color: var(--panel-2); --dv-inactivegroup-hiddenpanel-tab-color: var(--muted);
    --dv-separator-border: var(--line); --dv-tabs-container-scrollbar-color: var(--line-2); --dv-tabs-and-actions-container-height: 28px;
    --dv-tab-font-size: var(--fs-sm); --dv-drag-over-background-color: var(--accent-soft); --dv-drag-over-border-color: var(--accent);
  }
  /* Список скрытых вкладок лежит поверх документа: без рамки и тени он сливается с ним. */
  .dock :global(.dv-tabs-overflow-container) { border: 1px solid var(--line); border-radius: var(--r-md); box-shadow: var(--shadow); }
  /* Превью переноса: размер справа равен будущей зоне, подпись — место открытия (Т-43). Только над содержимым: тем же классом Dockview подсвечивает половину вкладки. */
  /* Подсветка стоит относительным позиционированием: к правому краю её прижимает только `left`, `right` не действует. */
  .dock :global(.dv-content-container .dv-drop-target-selection.dv-drop-target-right) { left: calc(100% - var(--zone-preview, 50%)) !important; width: var(--zone-preview, 50%) !important; }
  .dock :global(.dv-content-container .dv-drop-target-selection)::after { position: absolute; inset: 0; display: grid; place-items: center; color: var(--accent-text); font-size: var(--fs-sm); pointer-events: none; }
  .dock :global(.dv-content-container .dv-drop-target-selection.dv-drop-target-right)::after { content: "Откроется справа"; }
  .dock :global(.dv-content-container .dv-drop-target-selection.dv-drop-target-left)::after { content: "Откроется слева"; }
  .dock :global(.dv-content-container .dv-drop-target-selection.dv-drop-target-top)::after { content: "Откроется сверху"; }
  .dock :global(.dv-content-container .dv-drop-target-selection.dv-drop-target-bottom)::after { content: "Откроется снизу"; }
  .narrow-documents { display: none; }
  @media (max-width: 1100px) {
    /* Overlay Dockview содержит contain:layout paint: расширять нужно его, а не вложенный документ. */
    .narrow-documents { display: inline-block; }
    .dock :global(.dv-render-overlay:has(.workspace-content)) { left: 0 !important; top: 28px !important; width: 100% !important; height: calc(100% - 28px) !important; z-index: 10; background: var(--bg); }
    .dock :global(.dv-render-overlay:has(.workspace-content[data-foreground="false"])) { display: none !important; }
    /* Разделители групп лежат выше наложенной панели: перетаскивание по тексту двигало бы скрытую границу. */
    .dock :global(.dv-sash) { pointer-events: none; }
  }
</style>
