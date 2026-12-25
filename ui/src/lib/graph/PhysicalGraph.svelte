<script lang="ts">
  // Физический граф проекта (пункт плана 2.1.5): одна панель для мини-графа под навигацией и для вкладки «Граф».
  // Данные — срез `graph_physical` (physical-v1), физика — Web Worker, отрисовка — Canvas2D. Дизайн: docs/features/graphrag/physical-graph-design.md.
  import { onDestroy, onMount, untrack } from "svelte";
  import GraphSearchBundle from "../GraphSearchBundle.svelte";
  import Icon from "../Icon.svelte";
  import { label as uiLabel, explanation, limitText, graphNote, hasRussian } from "../labels";
  import { documents, ofDocuments, plural } from "../format";
  import { app } from "../app.svelte";
  import { appearance } from "../appearance.svelte";
  import { documentColor, keyOf } from "../appearance";
  import type { GraphStatus } from "../graph";
  import { graphDataLabel } from "../graph";
  import { BarsError } from "../types";
  import { draw, layoutLines, lineDistance, moduleColors, radiusOf, readPalette, toScreen, toWorld, type Camera, type Palette, type Scene, type Target } from "./draw";
  import { DEFAULT_FORCES, Layout, type Forces, type PNode } from "./layout";
  import { EDGE_KINDS, brightnessOf, drawStrength, springOf, widthOf, type EdgeKind, type GEdge, type GNode, type Mode, type SliceKind } from "./model";
  import { graphStatus, loadPhysical, loadQuery, semanticQuery, startGraphBuild, stopGraphBuild } from "./physical-api";
  import { CONTEXT_BUDGETS, DEFAULT_BUDGET, PROFILES, auditRequests, contextRequest, digestAudit, digestContext, digestImpact, digestMeaningPaths, digestTopics, emptyImpact, entitiesRequest, entityRoots, impactRequest, meaningPathRequest, pathDocuments, semanticError, topicsRequest, type AuditPass, type AuditSection, type AuditView, type ContextView, type Grouping, type ImpactEntry, type ImpactView, type MeaningPathView, type Proof, type Scope, type SemanticKind, type TaskProfile, type Topic, type TopicsView } from "./semantic";
  import { GRAPH_ACTIONS, NO_SELECTION_TEXT, actionState, buildControls, type ActionId } from "./entry";
  import { LOCAL_LIMITS, LOCAL_MAX_DEPTH, PATH_MAX_HOPS, adjacency, localGraph, mapPaths, type MapPath } from "./navigation";
  import { linkTitle, loadLinks, type IncomingLink } from "../document-links";
  import { graphScope } from "../graph-scope.svelte";
  import { commandAdapter } from "../command-adapters";
  import { findDocumentNode } from "../tree";
  import { FORCE_RANGE, defaultSettings, loadSettings, saveSettings, type PanelKind, type PanelSettings } from "./settings";
  import { INITIAL_LIMITS, MAX_LIMITS, PORTION, SliceStore, emptySlice, type Limits, type Slice } from "./slice";
  import { DEFAULT_DEPTH, MAX_DEPTH, QUERY_BUDGET, QUERY_MAX, acceptQuerySlice, queryRequest, shapeQuery, type QueryBuild, type QueryInfo, type QueryInput, type RetrievalKind, type ScoreKind } from "./query";

  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  let host: HTMLDivElement;
  let stage: HTMLDivElement;
  let menuAnchor: HTMLSpanElement;
  let canvas = $state<HTMLCanvasElement | null>(null);
  let mini = $state(false);
  let mounted = $state(false);
  let size = $state({ w: 0, h: 0 });

  /** Режим связей, порог близости и раскладка: отдельно для мини-графа и полного графа, по проекту (решение OQ-118). */
  let settings = $state<PanelSettings>(defaultSettings());
  const mode = $derived(settings.mode);
  const minS = $derived(settings.minS);
  const forces = $derived(settings.forces);
  const modeKinds = (m: Mode): SliceKind[] => (m === "links" ? ["markdown_link"] : m === "meaning" ? ["document_similarity"] : m === "chunks" ? ["chunk_similarity"] : ["markdown_link", "document_similarity", "chunk_similarity"]);
  const kinds = $derived.by(() => {
    const on = modeKinds(mode);
    return { markdown_link: on.includes("markdown_link"), document_similarity: on.includes("document_similarity"), chunk_similarity: on.includes("chunk_similarity"), query_result: true } as Record<EdgeKind, boolean>;
  });

  let store = new SliceStore();
  /** Общий срез проекта; `slice` — то, что рисуется: общий срез или он же с узлом запроса и его связями (вид запроса, Т-47). */
  let base = $state.raw<Slice>(emptySlice());
  let slice = $state.raw<Slice>(emptySlice());
  /** Активный вид запроса; null — общий вид. */
  let query = $state.raw<QueryInfo | null>(null);
  let queryDepth = $state(DEFAULT_DEPTH);
  let queryBudget = $state({ ...QUERY_BUDGET });
  /** Поиск, для которого вид уже включался, и поиск, из которого пользователь вернулся в общий вид. */
  let generalState: { positions: ReturnType<Layout["save"]>; camera: Camera; w: number; h: number; selection: Target; expanded: Record<number, number>; stopped: boolean; top: number } | null = null;
  let packageIndex = $state<number | null>(null);
  let queryKey = "";
  let queryOff = $state("");
  let queryEpoch = 0;
  let queryBuilt: QueryBuild | null = null;
  let queryError = $state("");
  let queryLoading = $state(false);
  let queryRequestKey = "";
  let loaded = $state(false);
  /** Вкладка уже открылась на объекте (или решила не открываться): повторно выбор по активному документу не выставляется. */
  let openedOnObject = false;
  let loading = $state(false);
  let loadError = $state("");
  let loadErrorKind = $state("");
  let status = $state<GraphStatus | null>(null);
  let limits: Limits = { ...INITIAL_LIMITS };
  let epoch = 0;
  /** Опрос состояния графа: каждое чтение открывает базу в воркере, поэтому часто — только пока идёт построение. */
  const STATUS_ACTIVE_MS = 2000;
  const STATUS_IDLE_MS = 20000;
  /** После пуска и остановки построения опрос остаётся частым, пока воркер не показал новое состояние. */
  const STATUS_SETTLE_MS = 10000;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let statusPending = false;
  /** Повод прочитать ещё раз появился, пока шёл предыдущий запрос: его ответ мог устареть. */
  let statusAgain = false;
  let statusFastUntil = 0;
  let disposed = false;

  let toast = $state("");
  let toastTimer = 0;
  let expanded = $state<Record<number, number>>({});
  const shownChunks = $derived(Object.values(expanded).reduce((a, b) => a + b, 0));
  let selected = $state<Target>(null);
  let tip = $state<{ text: string; x: number; y: number } | null>(null);
  let motion = $state<"running" | "idle" | "stopped" | "reduced">(reduced ? "reduced" : "idle");
  let stopped = $state(false);
  let view = $state<"map" | "list">("map");
  let listFilter = $state("");
  let isolatesOnly = $state(false);
  let findText = $state("");
  /** Текст, по которому уже нажат Enter, и номер выбранного совпадения: следующий Enter берёт следующее. */
  let findKey = $state("");
  let findAt = $state(0);
  let legendOpen = $state(false);
  /** Открытое меню: настройки раскладки. */
  let popover = $state<"settings" | "analysis" | null>(null);
  let notice = $state("");
  let analysisButton: HTMLButtonElement | undefined;
  let rendererError = $state("");
  let revision = $state(0);

  let layout = $state.raw<Layout | null>(null);
  let palette = $state.raw<Palette | null>(null);
  let cam: Camera = { x: 0, y: 0, k: 1 };
  let fitted = false;
  /** Верхний край холста внутри панели: по нему видно, что над картой появилась или исчезла полоса. */
  let stageTop = 0;
  /** Раскладка с нуля заказана, а готовые координаты ещё не пришли: в узлах рассев, холст держит прежний кадр. */
  let awaitingLayout = false;
  /** На холсте уже была карта этого проекта; до первого кадра держать нечего. */
  let painted = false;
  /** Узел, который надо поставить в центр, когда придут координаты; жест или выбор пользователя это отменяет. */
  let pendingFocus: number | null = null;
  /** После первой раскладки камера сама вписывает растущий граф, пока пользователь её не тронул (не дольше AUTO_FIT_MS). */
  let autoFitSince = 0;
  let lastAutoFit = 0;
  const AUTO_FIT_MS = 30000;
  /** Куда плавно едет камера при автовписывании; ручное действие отменяет движение. */
  let camTarget: Camera | null = null;
  let raf = 0;
  let hidden = false;
  let intersecting = true;
  let hovered: Target = null;
  let hostObserver: ResizeObserver | null = null;
  let themeObserver: MutationObserver | null = null;
  let io: IntersectionObserver | null = null;

  // Производные сравниваются по значению: перечитывание списка проектов не пересоздаёт модель графа.
  const projectPath = $derived(app.project?.path ?? null);
  const scopeKey = $derived(JSON.stringify(app.scope));
  const panelKind = (): PanelKind => (mini ? "mini" : "full");
  const project = () => app.project?.path ?? null;
  const owner = (index: number) => slice.nodes[index].owner;
  const label = (index: number) => slice.nodes[index].label;
  const chunksOfDoc = (index: number): number[] => slice.chunksOf.get(index) ?? [];

  /** Центр локального графа мини-панели: последний активный документ, если он есть в срезе (Т-43, раунд 27). */
  const focusIndex = $derived.by(() => {
    const path = app.activeDocument;
    if (!mini || !path) return null;
    const n = base.nodes.find((x) => x.kind === "document" && x.path === path && base.visibleDocs.has(x.index));
    return n ? n.index : null;
  });
  /** Локальный вид полной панели («Что рядом», 2.3.6): центр, глубина 1–3 и ступень пределов 200/800 → 350/1400 → 500/2000. */
  let localView = $state<{ center: number; depth: number; step: number } | null>(null);
  /** Наложения действий — путь по карте и входящие ссылки: карта не двигается, выделенное подписано, остальное приглушено. */
  let pathView = $state<{ from: number; to: number | null; directed: boolean; index: number } | null>(null);
  let inboundView = $state<{ center: number; state: "loading" | "ready" | "error"; sources: IncomingLink[]; known: boolean; error: string } | null>(null);
  let inboundEpoch = 0;
  /** Действие смыслового слоя (2.3.8): влияние, смысловой путь, контекст, обзор тем, аудит. Накладывается на карту, как путь и входящие; одно за раз. */
  interface SemanticState {
    kind: SemanticKind;
    /** Документ действия (влияние) или начало пути. */
    center: number | null;
    to: number | null;
    state: "form" | "loading" | "ready" | "error";
    error: string;
    /** Вариант смыслового пути. */
    index: number;
    structural: boolean;
    grouping: Grouping;
    /** Выделенная тема (номер) или все темы. */
    topic: number | null;
    section: AuditSection["id"];
    impact?: ImpactView;
    meaning?: MeaningPathView;
    context?: ContextView;
    topics?: TopicsView;
    audit?: AuditView;
  }
  let sem = $state.raw<SemanticState | null>(null);
  let semEpoch = 0;
  let ctxQuery = $state("");
  let ctxProfile = $state<TaskProfile>("implementation");
  let ctxBudget = $state(DEFAULT_BUDGET);
  let ctxSubgraph = $state(false);
  /** Подграф (2.3.7): узлы, отмеченные для «Искать в подграфе»; Shift+щелчок, «В подграф» и «Выбрать весь локальный граф». */
  let marks = $state.raw<ReadonlySet<number>>(new Set());

  const localCenter = () => (mini ? focusIndex : (localView?.center ?? null));
  const localDepth = () => (mini ? settings.depth : (localView?.depth ?? 1));
  /** Локальный граф: мини-панель — документ открытой вкладки, полная панель — выбранное действие; вид запроса после поиска важнее. */
  const isLocal = () => !query && localCenter() !== null;

  /** Связи между документами в текущем режиме: основа локального графа и пути по карте. */
  const navEdges = $derived(slice.edges.filter((e) => kinds[e.kind] && (e.kind === "markdown_link" || e.kind === "document_similarity") && passes(e) && slice.visibleDocs.has(e.a) && slice.visibleDocs.has(e.b)));
  /** Документ и его соседи по видимым связям режима на глубину `depth`; ссылки — в обе стороны. У мини-панели предела нет. */
  const localShape = $derived.by(() => (isLocal() ? localGraph(adjacency(navEdges), localCenter()!, localDepth(), mini ? undefined : LOCAL_LIMITS[localView!.step]) : null));

  function visibleNodes() {
    if (queryShape) return queryShape.nodes.map((index) => slice.nodes[index]);
    if (localShape) {
      const docs = localShape.depthOf;
      return slice.nodes.filter((n) => n.kind === "document" && docs.has(n.index));
    }
    const nodes = slice.nodes.filter((n) => n.kind === "document" && slice.visibleDocs.has(n.index));
    if (!mini) for (const [o, shown] of Object.entries(expanded)) for (const c of chunksOfDoc(Number(o)).slice(0, shown)) nodes.push(slice.nodes[c]);
    return nodes;
  }

  const passes = (e: GEdge) => e.kind === "markdown_link" || e.kind === "query_result" || e.s >= minS;

  /** Что известно о завершённом поиске окна; null — поиска нет, он идёт, закончился ошибкой или относится к другому проекту. */
  function queryInput(): QueryInput | null {
    const results = app.results;
    const shown = app.displayed;
    if (!results || !shown || shown.project !== project()) return null;
    // У worktree графа нет (ТР-9): его выдача легла бы на одноимённые документы основного checkout.
    if (shown.wt || app.selectionView !== null) return null;
    if (JSON.stringify({ modules: shown.modules, files: shown.files }) !== JSON.stringify(app.scope)) return null;
    // Поиск окна — один список (режимов «со связями» и «отношения» в нём нет): граф рисует вид запроса по его разделам.
    const requested: RetrievalKind = "hybrid";
    const scoreKind: ScoreKind = results.applied.score_kind;
    return { id: shown.requestId, text: shown.query, hits: results.results, bundle: undefined, scope: { modules: shown.modules, files: shown.files }, scoreKind, requested, applied: requested, fallback: null, minScore: results.applied.min_score };
  }

  /** Рисуемый срез: общий или вид запроса, смотря что включено. */
  function compose() {
    const input = queryInput();
    if (input && input.id !== queryOff && queryBuilt?.info.id === input.id) {
      slice = queryBuilt.slice;
      query = queryBuilt.info;
    } else {
      slice = base;
      query = null;
    }
  }

  const queryShape = $derived.by(() => (query ? shapeQuery(slice, query, mode) : null));

  async function requestQuery(fresh = false, checkSources = false) {
    const input = queryInput();
    const path = project();
    if (!input || !path) return;
    const request = queryRequest(input, queryDepth, minS, queryBudget, !checkSources && queryBuilt?.info.id === input.id ? queryBuilt.slice.snapshot : null);
    const key = JSON.stringify({ ...request, snapshot: null });
    const generation = ++queryEpoch;
    if (!checkSources && queryBuilt?.info.id === input.id && key === queryRequestKey) {
      queryLoading = false;
      queryError = "";
      if (fresh) layout?.clear();
      compose();
      rebuild(0.5, fresh);
      return;
    }
    queryLoading = true;
    queryError = "";
    try {
      const server = await loadQuery(path, request);
      if (generation !== queryEpoch || path !== project() || queryInput()?.id !== input.id || queryOff === input.id) return;
      const built = acceptQuerySlice(server, input);
      if (queryBuilt?.info.id === input.id && (queryBuilt.info.changedSnapshot || queryBuilt.slice.snapshot !== built.slice.snapshot)) built.info.changedSnapshot = true;
      // Пока раскладка с нуля не пришла, в узлах рассев: сохранять такие места нечего.
      const relay = fresh || awaitingLayout;
      const positions = !relay ? layout?.save() : undefined;
      const edgeKey = selectedEdgeKey();
      const selectedId = selected?.type === "node" ? slice.nodes[selected.index]?.id : undefined;
      const selectedPath = selected?.type === "node" ? slice.nodes[selected.index]?.path : undefined;
      layout?.clear();
      queryBuilt = built;
      queryRequestKey = key;
      compose();
      rebuild(relay ? 0.9 : 0.5, relay);
      if (positions) layout?.restore(positions);
      selected = selectedId ? { type: "node", index: slice.nodes.findIndex(n => n.id === selectedId || (!!selectedPath && n.path === selectedPath)) } : null;
      if (selected?.type === "node" && selected.index < 0) selected = null;
      if (edgeKey) selected = findEdge(edgeKey);
    } catch (error) {
      if (generation !== queryEpoch || path !== project() || queryInput()?.id !== input.id || queryOff === input.id) return;
      queryError = `Граф запроса не обновлён: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (generation === queryEpoch) queryLoading = false;
    }
  }

  type Forms = [string, string, string];
  const counted = (n: number, forms: Forms) => `${n} ${plural(n, forms)}`;
  const RESULT: Forms = ["результат", "результата", "результатов"];
  const RELATED: Forms = ["связанный источник", "связанных источника", "связанных источников"];
  const NODE: Forms = ["узел", "узла", "узлов"];
  const LINK: Forms = ["связь", "связи", "связей"];
  // После «из N»: родительный падеж.
  const OF_NODE: Forms = ["узла", "узлов", "узлов"];
  const OF_LINK: Forms = ["связи", "связей", "связей"];
  const OF_SECTION: Forms = ["раздела", "разделов", "разделов"];

  /** Запоминает общий вид (места узлов, камеру, выбор): к нему возвращает «Общий вид». Уже запомненный не перезаписывается, а рассев до готовой раскладки не запоминается. */
  function saveGeneral() {
    if (!generalState && layout && !awaitingLayout) generalState = { positions: layout.save(), camera: { ...cam }, w: size.w, h: size.h, selection: selected ? { ...selected } : null, expanded: { ...expanded }, stopped, top: stageTop };
  }

  function enterQuery() {
    if (!query) saveGeneral();
    localView = null;
    dropOverlay();
    expanded = {};
    packageIndex = app.graphPackage;
    app.graphPackage = null;
    queryOff = "";
    queryDepth = DEFAULT_DEPTH;
    queryBudget = { ...QUERY_BUDGET };
    selected = null;
    pendingFocus = null;
    void requestQuery(true);
    if (query) announce(`Запрос «${query.text}»: ${counted(query.results.length, RESULT)}, окружение глубины ${queryDepth}`);
  }

  function restoreGeneral() {
    // Места и камеру возвращает сам вид: ответа раскладки здесь ждать нечего (`restore` отменяет запуск).
    awaitingLayout = false;
    pendingFocus = null;
    layout?.clear();
    compose();
    if (!generalState) { rebuild(0.6, true); return; }
    const saved = generalState;
    generalState = null;
    expanded = saved.expanded;
    selected = saved.selection;
    stopped = saved.stopped;
    layout?.setGraph(visibleNodes(), visibleEdges(), owner);
    layout?.restore(saved.positions);
    cam = { ...saved.camera, x: saved.camera.x + (size.w - saved.w) / 2, y: saved.camera.y + (saved.h && size.h ? verticalShift(saved, { h: size.h, top: stageTop }) : (size.h - saved.h) / 2) };
    autoFitSince = 0;
    camTarget = null;
    revision++;
    schedule();
  }

  function leaveQuery() {
    if (!query) return;
    queryOff = query.id;
    queryEpoch++;
    queryError = "";
    queryLoading = false;
    restoreGeneral();
    announce("Общий вид проекта");
  }

  /** Поиск завершился, сброшен или заменён: вид запроса следует за сессией поиска окна. */
  function syncQuery() {
    if (!loaded || loadError) return;
    const input = queryInput();
    if (input) {
      if (input.id !== queryKey) {
        queryKey = input.id;
        enterQuery();
      }
    } else if (!app.searching && !app.searchError && queryKey) {
      queryKey = "";
      queryEpoch++;
      queryBuilt = null;
      queryError = "";
      queryLoading = false;
      queryOff = "";
      if (query) {
        restoreGeneral();
      }
    }
  }

  function setDepth(next: number) {
    if (next === queryDepth) return;
    queryDepth = next;
    queryBudget = { ...QUERY_BUDGET };
    void requestQuery();
  }

  function moreQuery() {
    queryBudget = { nodes: Math.min(QUERY_MAX.nodes, queryBudget.nodes * 2), edges: Math.min(QUERY_MAX.edges, queryBudget.edges * 2) };
    notice = "Показано больше узлов и связей: камера и позиции сохранены.";
    void requestQuery();
  }

  const queryAtMaximum = $derived(queryBudget.nodes >= QUERY_MAX.nodes && queryBudget.edges >= QUERY_MAX.edges);
  const queryOffered = $derived(!query && !!queryOff && queryInput()?.id === queryOff);
  const queryResultCount = $derived(query?.results.filter(r => r.channel !== "related").length ?? 0);
  const queryRelatedCount = $derived(query?.results.filter(r => r.channel === "related").length ?? 0);
  const queryMissing = $derived(query ? query.results.filter((r) => r.status !== "ready" || r.node === null).length : 0);
  const SOURCE_TEXT = { ready: "Актуален", no_graph_object: "Связи для версии выдачи недоступны", changed_since_search: "Документ изменён после поиска", deleted_since_search: "Документ удалён после поиска", unavailable: "Текущий файл недоступен" };

  function applyForces() {
    if (!layout) return;
    layout.setForces($state.snapshot(forces) as Forces);
    if (reduced) layout.settle(600, true);
    // Мягкий подогрев: карта плавно перетекает к новому равновесию, а не перекладывается заново.
    else if (!stopped) layout.reheat(0.3);
    revision++;
    schedule();
  }

  function resetForces() {
    settings.forces = { ...DEFAULT_FORCES };
    applyForces();
  }

  function onThreshold(event: Event) {
    settings.minS = Number((event.currentTarget as HTMLInputElement).value);
    if (query) { void requestQuery(true); return; }
    rebuild(0.35);
  }

  /** Выбранная связь по виду и идентификаторам узлов: номера рёбер и узлов между срезами не сохраняются. */
  function selectedEdgeKey(): string | null {
    const e = selected?.type === "edge" ? slice.edges[selected.id] : undefined;
    return e ? edgeKeyOf(e) : null;
  }

  /** Направление есть только у ссылки; у остальных связей порядок концов не важен. */
  function edgeKeyOf(e: GEdge): string {
    const ends = [slice.nodes[e.a].id, slice.nodes[e.b].id];
    if (e.kind !== "markdown_link") ends.sort();
    return JSON.stringify([e.kind, ...ends]);
  }

  function findEdge(key: string): Target {
    const edge = visibleEdges().find((e) => edgeKeyOf(e) === key);
    return edge ? { type: "edge", id: edge.id } : null;
  }

  function visibleEdges(nodes = visibleNodes()): GEdge[] {
    const set = new Set(nodes.map((n) => n.index));
    return slice.edges.filter((e) => kinds[e.kind] && passes(e) && !(mini && e.kind === "chunk_similarity") && set.has(e.a) && set.has(e.b) && (!queryShape?.edgeIds || e.kind === "query_result" || queryShape.edgeIds.has(e.id)) && (!localShape || localShape.edgeIds.has(e.id)));
  }

  /** `fresh` — переложить с нуля (смена режима или первая загрузка): расположение определяют только текущие связи. */
  function rebuild(reheat = 0.55, fresh = false) {
    if (!layout) return;
    const nodes = visibleNodes();
    layout.setGraph(nodes, visibleEdges(nodes), owner);
    // Новый набор отменяет ответ прежнего: пока раскладка с нуля не пришла, она заказывается заново.
    if (fresh || awaitingLayout) {
      awaitingLayout = nodes.length > 0;
      layout.reseed();
      // Остановка и reduced motion: раскладка считается сразу, без анимации; иначе — подготовка без показа (первые
      // шаги из рассева самые резкие) и дальше спокойное движение.
      if (reduced || stopped) layout.settle(600, true);
      else {
        layout.settle(100);
        layout.reheat(0.5);
      }
      autoFitSince = performance.now();
      lastAutoFit = 0;
    } else if (reduced) layout.settle(600, true);
    else if (!stopped) layout.reheat(reheat);
    revision++;
    schedule();
  }

  function schedule() {
    if (!hidden && !raf && canvas) raf = requestAnimationFrame(frame);
  }

  function frame() {
    raf = 0;
    if (hidden || !layout || !canvas) return;
    if (camTarget) {
      const t = camTarget;
      const near = Math.abs(t.k - cam.k) < 0.002 * t.k && Math.abs(t.x - cam.x) < 0.6 && Math.abs(t.y - cam.y) < 0.6;
      cam = near ? t : { k: cam.k + (t.k - cam.k) * 0.18, x: cam.x + (t.x - cam.x) * 0.18, y: cam.y + (t.y - cam.y) * 0.18 };
      if (near) camTarget = null;
      else schedule();
    }
    paint();
    // Следующий шаг физики — только после показанного кадра: один шаг на кадр.
    layout.frameDone();
    const next = reduced ? "reduced" : stopped ? "stopped" : layout.active && !hidden ? "running" : "idle";
    if (next !== motion) motion = next;
  }

  /** Порция координат от worker: пока раскладка новая и камеру не трогали, граф вписывается по мере роста. */
  function onPositions(settled: boolean) {
    if (awaitingLayout) {
      // Шаг физики, успевший раньше расчёта, ещё близок к рассеву.
      if (!settled) return;
      awaitingLayout = false;
    }
    revision++;
    // До автовписывания: фокус на узле его отменяет.
    applyFocus();
    if (autoFitSince && size.w > 1 && layout?.nodes.length) {
      const now = performance.now();
      const idle = !layout.active || reduced || stopped;
      if (now - autoFitSince > AUTO_FIT_MS) autoFitSince = 0;
      else if (idle || now - lastAutoFit > 300) {
        lastAutoFit = now;
        fit(true);
        if (idle || query) autoFitSince = 0;
      }
    }
    schedule();
  }

  function related(): Set<number> {
    const set = new Set<number>();
    if (!layout) return set;
    if (selected?.type === "node") {
      for (const l of layout.links) {
        if (!kinds[l.edge.kind]) continue;
        if (l.source.index === selected.index) set.add(l.target.index);
        else if (l.target.index === selected.index) set.add(l.source.index);
      }
      // Чанки раскрытого документа и владелец чанка входят в окружение выбора: это группа, а не связь.
      const picked = slice.nodes[selected.index];
      if (picked.kind === "document") for (const c of chunksOfDoc(picked.index).slice(0, expanded[picked.index] ?? 0)) set.add(c);
      else set.add(picked.owner);
    } else if (selected?.type === "edge") {
      const l = layout.links.find((x) => x.edge.id === (selected as { id: number }).id);
      if (l) set.add(l.source.index).add(l.target.index);
    }
    return set;
  }

  function markedNodes(): Set<number> {
    const set = new Set<number>();
    const q = findText.trim().toLowerCase();
    if (!layout) return set;
    for (const n of layout.nodes) {
      if (q && n.node.label.toLowerCase().includes(q)) set.add(n.index);
      if (isolatesOnly && n.degree === 0) set.add(n.index);
    }
    return set;
  }

  /** Цвет модуля для узлов без назначенного цвета: по всем модулям среза, чтобы цвет не менялся от вида. */
  const moduleMap = $derived(moduleColors(base.nodes.filter((n) => n.kind === "document").map((n) => n.module)));

  /** Т-38: цвет документа — свой или папки; чанк берёт цвет документа. Узлы без цвета красятся цветом модуля. */
  const assigned = (node: GNode): string | null => (node.kind === "query" ? null : documentColor(appearance.data, keyOf(node.docsPath)));
  $effect(() => { void appearance.data; untrack(schedule); });

  function packageEdges(): Set<number> {
    const found = new Set<number>();
    const bundle = query?.bundle;
    if (!bundle || packageIndex === null) return found;
    const item = bundle.items[packageIndex];
    if (!item) return found;
    const assertions = item.type === "path" || item.type === "impact" ? item.path.steps.flatMap(step => bundle.assertions.filter(e => e.id === step.edge)) : item.type === "relation" ? [item.assertion] : item.type === "edge" ? [item.edge] : [];
    const ownerPath = (id: string) => {
      const node = bundle.nodes.find(n => n.reference.id === id);
      return bundle.sources.find(s => s.reference.id === id || node?.source_ids.includes(s.reference.id))?.path;
    };
    for (const edge of assertions) {
      const a = ownerPath(edge.from), b = ownerPath(edge.to);
      for (const physical of visibleEdges()) {
        if (physical.kind === "query_result") continue;
        const x = slice.nodes[physical.a], y = slice.nodes[physical.b];
        if (x.ghost || y.ghost) continue;
        const current = [x, y].every(n => bundle.sources.some(s => s.path === n.path && s.reference.revision === n.revision));
        if (current && (x.path === a && y.path === b || x.path === b && y.path === a)) found.add(physical.id);
      }
    }
    return found;
  }

  function paint() {
    if (!canvas || !layout || !palette || size.w < 2) return;
    if (awaitingLayout && painted) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      rendererError = "Canvas недоступен: карта заменена списком.";
      view = "list";
      return;
    }
    const groups = Object.entries(expanded).map(([o, shown]) => ({ owner: Number(o), shown, total: slice.nodes[Number(o)]?.chunks ?? shown }));
    const scene: Scene = {
      w: size.w, h: size.h, dpr: window.devicePixelRatio || 1, cam, nodes: layout.nodes, links: layout.links, palette, kinds,
      highlighted: packageEdges(), selected, hovered, related: related(), marked: markedNodes(), groups, mini, modules: moduleMap, assigned, focus: isLocal() ? localCenter() : null, overlay, subgraph: marks,
    };
    // Присваивание размера стирает холст, поэтому только здесь, перед отрисовкой.
    const width = Math.max(1, Math.round(size.w * scene.dpr));
    const height = Math.max(1, Math.round(size.h * scene.dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    draw(ctx, scene);
    if (layout.nodes.length) painted = true;
  }

  /** Насколько сдвинуть камеру по вертикали: размер окна центрирует, а полоса над картой не двигает узлы на экране. */
  function verticalShift(from: { h: number; top: number }, to: { h: number; top: number }): number {
    return (to.top + to.h - from.top - from.h) / 2 - (to.top - from.top);
  }

  /** Центр на узле: сразу, если координаты готовы, иначе после расчёта раскладки. */
  function focusNode(index: number) {
    pendingFocus = index;
    camTarget = null;
    applyFocus();
  }

  function applyFocus() {
    if (pendingFocus === null || awaitingLayout || size.w <= 1) return;
    const p = layout?.get(pendingFocus);
    pendingFocus = null;
    if (!p) return;
    const k = Math.max(cam.k, 1.1);
    autoFitSince = 0;
    camTarget = null;
    fitted = true;
    cam = { k, x: size.w / 2 - p.x * k, y: size.h / 2 - p.y * k };
    schedule();
  }

  function fit(auto = false) {
    if (!auto) {
      pendingFocus = null;
      autoFitSince = 0;
      camTarget = null;
    }
    if (!layout || size.w < 2) return;
    const raw = layout.bounds();
    if (!raw) return;
    // Локальный граф: документ в центре карты, как в Obsidian; границы симметричны вокруг него.
    const centre = isLocal() && localCenter() !== null ? layout.get(localCenter()!) : undefined;
    const b = centre
      ? (() => {
          const rx = Math.max(centre.x - raw.x0, raw.x1 - centre.x);
          const ry = Math.max(centre.y - raw.y0, raw.y1 - centre.y);
          return { x0: centre.x - rx, x1: centre.x + rx, y0: centre.y - ry, y1: centre.y + ry };
        })()
      : raw;
    const pad = mini ? 14 : 36;
    const k = Math.min(1.6, Math.max(0.12, Math.min((size.w - pad * 2) / Math.max(40, b.x1 - b.x0), (size.h - pad * 2) / Math.max(40, b.y1 - b.y0))));
    const target = { k, x: size.w / 2 - ((b.x0 + b.x1) / 2) * k, y: size.h / 2 - ((b.y0 + b.y1) / 2) * k };
    if (auto && fitted && !reduced) camTarget = target;
    else {
      cam = target;
      camTarget = null;
    }
    fitted = true;
    schedule();
  }

  function zoomAt(factor: number, sx = size.w / 2, sy = size.h / 2) {
    pendingFocus = null;
    autoFitSince = 0;
    camTarget = null;
    const k = Math.min(6, Math.max(0.1, cam.k * factor));
    const [wx, wy] = toWorld(cam, sx, sy);
    cam = { k, x: sx - wx * k, y: sy - wy * k };
    schedule();
  }

  function setStopped(value: boolean) {
    stopped = value;
    if (value) {
      layout?.cool();
      // `cool` отбрасывает ответ заказанной раскладки: она считается заново без движения.
      if (awaitingLayout) layout?.settle(600, true);
    } else layout?.reheat(0.3);
    motion = reduced ? "reduced" : value ? "stopped" : "idle";
    schedule();
  }

  async function toggleExpand(index: number) {
    if (mini || query || localView) return;
    const n = slice.nodes[index];
    if (n.kind !== "document" || !n.chunks) return;
    if (expanded[index]) {
      const { [index]: _, ...rest } = expanded;
      expanded = rest;
      if (mode === "chunks" && !Object.keys(rest).length) settings.mode = "meaning";
      if (selected?.type === "node" && slice.nodes[selected.index].owner === index && selected.index !== index) selected = { type: "node", index };
      rebuild(0.5);
    } else {
      expanded = { ...expanded, [index]: Math.min(PORTION, n.chunks) };
      await load("expand");
    }
  }

  async function moreChunks(index: number) {
    const total = slice.nodes[index].chunks;
    expanded = { ...expanded, [index]: Math.min(total, (expanded[index] ?? 0) + PORTION) };
    await load("expand");
  }

  const MODES: Mode[] = ["links", "meaning", "chunks", "all"];
  const modeNote = (m: Mode) =>
    m === "links"
      ? "Режим: ссылки между документами. Стрелка — куда ведёт ссылка"
      : m === "meaning"
        ? `Режим: близость документов по смыслу, сила от ${minS.toFixed(2)}`
        : m === "chunks"
          ? `Режим: близость чанков по смыслу, сила от ${minS.toFixed(2)}`
          : `Режим: все связи — ссылки и близость по смыслу вместе, сила от ${minS.toFixed(2)}`;

  function announce(text: string) {
    toast = text;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast = ""), 2600);
  }

  const availableModes = $derived<Mode[]>(!mini && shownChunks > 0 ? ["links", "meaning", "chunks", "all"] : ["links", "meaning", "all"]);

  function setMode(next: Mode, say = true) {
    if (next === mode) return;
    settings.mode = next;
    if (selected?.type === "edge" && !kinds[slice.edges[selected.id].kind]) selected = null;
    if (say) announce(modeNote(next));
    rebuild(0.8, true);
  }

  function cycleMode() {
    const list = availableModes;
    setMode(list[(list.indexOf(mode) + 1) % list.length]);
  }

  /** Увеличивает пределы среза до максимума и запрашивает тот же снимок: камера и позиции сохраняются. */
  async function continueSlice() {
    const next = (value: number, max: number) => Math.min(max, value * 2);
    limits = {
      max_documents: next(limits.max_documents, MAX_LIMITS.max_documents),
      max_chunks: next(limits.max_chunks, MAX_LIMITS.max_chunks),
      max_edges: next(limits.max_edges, MAX_LIMITS.max_edges),
      max_bytes: next(limits.max_bytes, MAX_LIMITS.max_bytes),
    };
    notice = "Продолжение того же снимка: добавлены ещё документы и связи, камера и позиции сохранены.";
    await load("more");
  }

  const atMaximum = $derived(slice.applied.max_documents >= MAX_LIMITS.max_documents && slice.applied.max_edges >= MAX_LIMITS.max_edges);

  function select(target: Target) {
    // Пока выбирается вторая вершина пути, щелчок по документу выбирает её, а пустое место выбор не снимает.
    if (pathView && pathView.to === null) {
      if (target?.type === "node") pickPathEnd(target.index);
      return;
    }
    pendingFocus = null;
    selected = target;
    if (target) notice = "";
    schedule();
  }

  function pointer(event: PointerEvent): [number, number] {
    const r = canvas!.getBoundingClientRect();
    return [event.clientX - r.left, event.clientY - r.top];
  }

  function hit(sx: number, sy: number): Target {
    if (!layout) return null;
    let best: PNode | null = null;
    let bestD = Infinity;
    for (const n of layout.nodes) {
      const [x, y] = toScreen(cam, n.x, n.y);
      const d = Math.hypot(x - sx, y - sy);
      const reach = Math.max(8, radiusOf(n, cam) + 4);
      if (d < reach && d < bestD) {
        best = n;
        bestD = d;
      }
    }
    if (best) return { type: "node", index: best.index };
    let edge: GEdge | null = null;
    let edgeD = 6;
    for (const d of layoutLines(layout.links, kinds)) {
      const dist = lineDistance(d, cam, sx, sy);
      if (dist < edgeD) {
        edge = d.link.edge;
        edgeD = dist;
      }
    }
    return edge ? { type: "edge", id: edge.id } : null;
  }

  let drag: { mode: "pan" | "node"; index: number; sx: number; sy: number; cam: Camera; moved: boolean; target: Target; shift: boolean } | null = null;

  function onDown(event: PointerEvent) {
    if (event.button !== 0 || !canvas) return;
    canvas.setPointerCapture(event.pointerId);
    canvas.focus({ preventScroll: true });
    const [sx, sy] = pointer(event);
    const target = hit(sx, sy);
    drag = target?.type === "node" ? { mode: "node", index: target.index, sx, sy, cam, moved: false, target, shift: event.shiftKey } : { mode: "pan", index: -1, sx, sy, cam, moved: false, target, shift: event.shiftKey };
  }

  function onMove(event: PointerEvent) {
    if (!canvas) return;
    const [sx, sy] = pointer(event);
    if (drag) {
      if (Math.hypot(sx - drag.sx, sy - drag.sy) > 3) drag.moved = true;
      if (!drag.moved) return;
      pendingFocus = null;
      if (drag.mode === "pan") {
        autoFitSince = 0;
        camTarget = null;
      }
      if (drag.mode === "pan") cam = { ...drag.cam, x: drag.cam.x + sx - drag.sx, y: drag.cam.y + sy - drag.sy };
      else {
        const [wx, wy] = toWorld(cam, sx, sy);
        layout?.dragTo(drag.index, wx, wy);
        if (!stopped && !reduced) layout?.reheat(0.25);
      }
      tip = null;
      schedule();
      return;
    }
    const target = hit(sx, sy);
    const same = JSON.stringify(target) === JSON.stringify(hovered);
    if (same) return;
    hovered = target;
    canvas.style.cursor = target ? "pointer" : "grab";
    if (target?.type === "node") tip = { text: `${label(target.index)} · ${slice.nodes[target.index].kind === "document" ? "документ" : slice.nodes[target.index].kind === "query" ? "запрос" : "чанк"}`, x: sx, y: sy };
    else if (target?.type === "edge") {
      const e = slice.edges[target.id];
      tip = { text: `${uiLabel("edgeKind", e.kind).text} · ${edgeTitle(e)}`, x: sx, y: sy };
    } else tip = null;
    schedule();
  }

  function onUp() {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.mode === "node") layout?.dragEnd(d.index);
    if (!d.moved) {
      if (d.shift && !mini && d.target?.type === "node") toggleMark(d.target.index);
      else select(d.target);
    }
    schedule();
  }

  function onLeave() {
    if (drag) return;
    hovered = null;
    tip = null;
    schedule();
  }

  function onDouble(event: MouseEvent) {
    const r = canvas!.getBoundingClientRect();
    const target = hit(event.clientX - r.left, event.clientY - r.top);
    if (target?.type === "node") void toggleExpand(target.index);
  }

  function onWheel(event: WheelEvent) {
    event.preventDefault();
    const r = canvas!.getBoundingClientRect();
    zoomAt(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - r.left, event.clientY - r.top);
  }

  function neighbourInDirection(from: number, dx: number, dy: number): number | null {
    const a = layout?.get(from);
    if (!a || !layout) return null;
    let best: PNode | null = null;
    let bestScore = Infinity;
    for (const n of layout.nodes) {
      if (n.index === from) continue;
      const vx = n.x - a.x;
      const vy = n.y - a.y;
      const dist = Math.hypot(vx, vy) || 1;
      const cos = (vx * dx + vy * dy) / dist;
      if (cos < 0.5) continue;
      const score = dist * (2 - cos);
      if (score < bestScore) {
        best = n;
        bestScore = score;
      }
    }
    return best ? best.index : null;
  }

  /** Узел дерева документа карты; раздел, запрос, неразрешённая ссылка и документ вне дерева файлового меню не имеют. */
  function fileNode(index: number) {
    const n = slice.nodes[index];
    return n?.kind === "document" && !n.ghost ? findDocumentNode(app.tree, n.path) : undefined;
  }

  /** Меню файла дерева для документа карты: якорь в точке нажатия размечается как строка дерева, и меню открывает общий ContextMenu. */
  function openFileMenu(index: number, clientX: number, clientY: number): boolean {
    const node = fileNode(index);
    if (!node?.documentPath) return false;
    tip = null;
    Object.assign(menuAnchor.dataset, { menuKind: "file", menuPlace: "tree", documentPath: node.documentPath, treeNode: node.path, treeKind: node.kind });
    const r = stage.getBoundingClientRect();
    menuAnchor.style.left = `${clientX - r.left}px`;
    menuAnchor.style.top = `${clientY - r.top}px`;
    menuAnchor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY }));
    return true;
  }

  /** Слушатель на самом холсте: он срабатывает раньше общего меню окна. Пустое место и не-документы идут прежним путём. */
  function fileMenu(element: HTMLCanvasElement) {
    const onMenu = (event: MouseEvent) => {
      const r = element.getBoundingClientRect();
      const target = hit(event.clientX - r.left, event.clientY - r.top);
      if (target?.type !== "node" || !openFileMenu(target.index, event.clientX, event.clientY)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    element.addEventListener("contextmenu", onMenu);
    return { destroy: () => element.removeEventListener("contextmenu", onMenu) };
  }

  /** Shift+F10 и ContextMenu: меню выбранного документа у его узла. */
  function keyboardMenu(): boolean {
    if (selected?.type !== "node" || !canvas) return false;
    const node = layout?.get(selected.index);
    if (!node) return false;
    const [x, y] = toScreen(cam, node.x, node.y);
    const r = canvas.getBoundingClientRect();
    return openFileMenu(selected.index, r.left + x, r.top + y);
  }

  function onKey(event: KeyboardEvent) {
    if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
      if (!keyboardMenu()) return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // Сочетания с Ctrl, Cmd и Alt принадлежат окну: буквы графа их не поглощают.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[event.key]) {
      event.preventDefault();
      // При выборе второй вершины пути стрелки только переносят выбор: select() сразу строил бы путь, подтверждает Enter.
      if (pathView && pathView.to === null) {
        const next = neighbourInDirection(selected?.type === "node" ? selected.index : pathView.from, ...arrows[event.key]);
        if (next !== null) {
          pendingFocus = null;
          selected = { type: "node", index: next };
          schedule();
        }
        event.stopPropagation();
        return;
      }
      if (selected?.type !== "node") {
        const first = [...(layout?.nodes ?? [])].sort((x, y) => y.degree - x.degree)[0];
        if (first) select({ type: "node", index: first.index });
        return;
      }
      const next = neighbourInDirection(selected.index, ...arrows[event.key]);
      if (next !== null) select({ type: "node", index: next });
    } else if (event.key === "Escape") {
      select(null);
    } else if (!mini && event.code === "KeyL" && selectedNode?.kind === "document") startLocal(selectedNode.index);
    else if (!mini && event.code === "KeyP" && selectedNode?.kind === "document") startPath(selectedNode.index);
    else if (!mini && event.code === "KeyI" && selectedNode?.kind === "document") startImpact(selectedNode.index);
    else if (!mini && pathView && !sem && event.code === "BracketLeft") shiftVariant(-1);
    else if (!mini && pathView && !sem && event.code === "BracketRight") shiftVariant(1);
    else if (!mini && sem?.kind === "meaning-path" && event.code === "BracketLeft") shiftMeaning(-1);
    else if (!mini && sem?.kind === "meaning-path" && event.code === "BracketRight") shiftMeaning(1);
    else if (!mini && event.key === "Backspace" && (localView || pathView || inboundView || sem)) {
      event.preventDefault();
      goGeneral();
    }
    else if (event.code === "KeyO" && selected?.type === "node" && selectedNode?.kind !== "query") openSource(selected.index, undefined, !mini);
    else if (event.key === "Enter" && pathView && pathView.to === null && selected?.type === "node") pickPathEnd(selected.index);
    else if (event.key === "Enter" && selected?.type === "node") void toggleExpand(selected.index);
    else if (event.key === " " && selected?.type === "node") {
      event.preventDefault();
      if (event.shiftKey && !mini) toggleMark(selected.index);
      else pin(selected.index);
    } else if (event.key.toLowerCase() === "m" || event.key.toLowerCase() === "ь") cycleMode();
    else if (event.key === "+" || event.key === "=") zoomAt(1.25);
    else if (event.key === "-") zoomAt(0.8);
    else if (event.key.toLowerCase() === "f" || event.key === "0") fit();
    else return;
    event.stopPropagation();
  }

  /** Escape закрывает по порядку меню, легенду и выбор второй вершины пути; нажатие мимо всплывающей панели закрывает её. Фаза перехвата: холст останавливает свой Escape сам. */
  function dismiss(element: HTMLElement) {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Закрываемая панель уносит с собой фокус: тогда он переходит на панель графа, иначе следующий Escape уйдёт мимо.
      const holdsFocus = (selector: string) => !!document.activeElement?.closest(selector) && element.contains(document.activeElement);
      if (popover) {
        if (popover === "analysis") analysisButton?.focus();
        else if (holdsFocus(".pop")) element.focus({ preventScroll: true });
        popover = null;
      } else if (legendOpen && view === "map") {
        if (holdsFocus(".legend")) element.focus({ preventScroll: true });
        legendOpen = false;
      } else if (pathView && pathView.to === null) {
        dropOverlay();
        schedule();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onPointer = (event: PointerEvent) => {
      const at = event.target as Element;
      if (popover && !(element.contains(at) && at.closest(".pop, [data-pop-toggle]"))) popover = null;
    };
    element.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointer, true);
    return {
      destroy() {
        element.removeEventListener("keydown", onKeyDown, true);
        document.removeEventListener("pointerdown", onPointer, true);
      },
    };
  }

  const focusFirst = (element: HTMLElement) => { element.querySelector("button")?.focus(); };
  /** Меню «Анализ»: стрелки, Home и End ходят по пунктам; Tab закрывает меню и уходит дальше от его кнопки. */
  function menuKeys(event: KeyboardEvent) {
    if (event.key === "Tab") {
      analysisButton?.focus();
      popover = null;
      return;
    }
    const items = [...(event.currentTarget as HTMLElement).querySelectorAll("button")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const to: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at > 0 ? at - 1 : items.length - 1, Home: 0, End: items.length - 1 };
    if (!(event.key in to)) return;
    event.preventDefault();
    event.stopPropagation();
    items[to[event.key] % items.length]?.focus();
  }
  /** Легенда берёт фокус только при открытии: после «списка» она монтируется заново, а фокус остаётся на кнопке вида. */
  let focusLegend = false;
  const focusOpenedLegend = (element: HTMLElement) => { if (focusLegend) focusFirst(element); focusLegend = false; };
  /** Карты на экране нет: масштаб, «Вписать» и легенда относятся только к ней. */
  const offMap = $derived(view !== "map" || !!rendererError);
  const OFF_MAP = "Сначала вернитесь к карте";

  // ---------- Команды списка действий и назначенные им сочетания (keyboard-design.md, «Каталог действий графа»).

  /** Ближайшая доступная «следующая порция» того вида, что на экране. */
  function nextPortion(): (() => void) | null {
    if (query) return queryShape?.truncated && !queryAtMaximum ? moreQuery : null;
    if (localView) return localShape?.truncated && localView.step < LOCAL_LIMITS.length - 1 ? moreLocal : null;
    return slice.truncated && !atMaximum && !loading ? () => void continueSlice() : null;
  }

  function shiftPath(delta: number) {
    if (sem?.kind === "meaning-path") shiftMeaning(delta);
    else shiftVariant(delta);
  }

  /** Документ, чьи разделы раскрыты и относятся к выбранному узлу. */
  function expandedOwner(): number | null {
    if (selected?.type !== "node") return null;
    const index = owner(selected.index);
    return expanded[index] ? index : null;
  }

  function graphCommands() {
    const find = () => { host.querySelector<HTMLInputElement>('[aria-label="Найти узел графа"]')?.focus(); };
    const picked = () => (selected?.type === "node" ? selected.index : null);
    const identity = () => JSON.stringify(selected);
    /** Команда карты: есть и в мини-графе. */
    const map = (run: () => void, reason: () => string | undefined = () => undefined) => ({
      run,
      identity,
      reason: () => (!loaded || loadError ? "Граф ещё не загружен" : reason()),
    });
    /** Команда полного графа: у мини-графа нет её панелей и действий. */
    const full = (run: () => void, reason: () => string | undefined = () => undefined) => map(run, () => (mini ? "Откройте вкладку «Граф»" : reason()));
    const onDocument = (run: (index: number) => void) => full(() => run(picked()!), () => (selectedNode?.kind === "document" ? undefined : "Выберите документ на карте"));
    const node = () => (selectedNode && selectedNode.kind !== "query" ? undefined : "Выберите узел на карте");
    const onMap = () => (offMap ? OFF_MAP : undefined);
    const variants = () => ((sem?.kind === "meaning-path" ? (sem.meaning?.paths.length ?? 0) : sem ? 0 : paths.length) > 1 ? undefined : "Нет других вариантов пути");
    return {
      "graph.find": full(find),
      "graph.more": full(() => nextPortion()?.(), () => (nextPortion() ? undefined : "Больше показывать нечего")),
      "graph.source": map(() => openSource(picked()!, undefined, !mini), node),
      "graph.inspect": full(() => { const panel = host.querySelector<HTMLElement>(".inspector"); if (panel) { panel.tabIndex = -1; panel.focus(); } }, () => (selected || sem ? undefined : "Выберите узел или связь")),
      "graph.expand": full(() => void toggleExpand(picked()!), () => (!query && !localView && selectedNode?.kind === "document" && selectedNode.chunks && !expanded[picked()!] ? undefined : "Выберите свёрнутый документ с разделами на общей карте")),
      "graph.collapse": full(() => void toggleExpand(expandedOwner()!), () => (!query && !localView && expandedOwner() !== null ? undefined : "Выберите раскрытый документ")),
      "graph.local": onDocument(startLocal),
      "graph.project": full(() => { goGeneral(); leaveQuery(); }, () => (query || localView || pathView || inboundView || sem ? undefined : "Уже показан общий граф")),
      "graph.query": full(enterQuery, () => (query ? "Граф запроса уже показан" : queryInput() ? undefined : app.displayed?.wt ? "Граф есть только у основного checkout" : "Сначала выполните поиск")),
      "graph.pathStart": onDocument(startPath),
      "graph.pathEnd": full(find, () => (pathView && pathView.to === null ? undefined : "Сначала начните путь: «Путь до…»")),
      "graph.pathNext": full(() => shiftPath(1), variants),
      "graph.pathPrevious": full(() => shiftPath(-1), variants),
      "graph.impact": onDocument(startImpact),
      "graph.scope": full(searchInSubgraph, () => (subgraphDocs.length ? undefined : "Отметьте документы подграфа (Shift+щелчок)")),
      "graph.context": full(() => openContext(marks.size > 0)),
      "graph.pin": map(() => pin(picked()!), node),
      "graph.motion": map(() => setStopped(!stopped), () => (reduced ? "Движение отключено настройкой системы" : undefined)),
      "graph.zoomIn": map(() => zoomAt(1.25), onMap),
      "graph.zoomOut": map(() => zoomAt(0.8), onMap),
      "graph.fit": map(() => fit(), onMap),
      "graph.list": full(() => { view = view === "list" ? "map" : "list"; }),
      "graph.legend": full(() => { legendOpen = !legendOpen; focusLegend = legendOpen; popover = null; }, onMap),
    };
  }

  // ---------- Действия навигации (2.3.6): «Что рядом», «Кто ссылается», «Путь до…».

  const isDocument = (index: number) => slice.nodes[index]?.kind === "document";

  /** Снимает наложение действия; запрос, ещё не вернувшийся из индекса ссылок, отбрасывается. */
  function dropOverlay() {
    pathView = null;
    inboundView = null;
    inboundEpoch++;
    sem = null;
    semEpoch++;
  }

  /** «Общий вид»: убирает наложение и локальный вид и возвращает прежние места узлов, камеру и выбор (OQ-144). */
  function goGeneral() {
    dropOverlay();
    if (localView) {
      localView = null;
      restoreGeneral();
      announce("Общий вид проекта");
    } else schedule();
  }

  /** «Что рядом»: карта перекладывается вокруг документа; прежний общий вид или вид запроса остаются доступны возвратом. */
  function startLocal(index: number) {
    if (mini || !isDocument(index)) return;
    dropOverlay();
    if (query) leaveQuery();
    saveGeneral();
    pendingFocus = null;
    expanded = {};
    localView = { center: index, depth: 1, step: 0 };
    selected = { type: "node", index };
    rebuild(0.9, true);
    announce(`Локальный граф «${label(index)}»: соседи, глубина 1`);
  }

  function setLocalDepth(depth: number) {
    if (!localView || depth === localView.depth) return;
    localView.depth = depth;
    rebuild(0.6);
    autoFitSince = performance.now();
    lastAutoFit = 0;
  }

  function moreLocal() {
    if (!localView || localView.step >= LOCAL_LIMITS.length - 1) return;
    localView.step++;
    notice = "Показано больше узлов и связей: камера и позиции сохранены.";
    rebuild(0.5);
  }

  /** «Путь до…»: второй документ выбирается щелчком, в поиске узла или в списке; карта не двигается. */
  function startPath(index: number) {
    if (mini || !isDocument(index)) return;
    dropOverlay();
    pathView = { from: index, to: null, directed: false, index: 0 };
    announce(`Путь от «${label(index)}»: выберите второй документ`);
    schedule();
  }

  function pickPathEnd(index: number) {
    if (!pathView || pathView.to !== null) return;
    if (!isDocument(index)) {
      notice = "Путь строится между документами: выберите документ.";
      return;
    }
    if (index === pathView.from) {
      notice = "Выберите другой документ: начало пути уже выбрано.";
      return;
    }
    notice = "";
    pathView.to = index;
    pathView.index = 0;
    // Выбор, перенесённый стрелками, возвращается к началу пути — как при выборе щелчком.
    selected = { type: "node", index: pathView.from };
    schedule();
  }

  function shiftVariant(delta: number) {
    if (!pathView || paths.length < 2) return;
    pathView.index = (pathView.index + delta + paths.length) % paths.length;
    schedule();
  }

  /** «Кто ссылается»: свежий индекс ссылок воркера; ошибка чтения не превращается в «никто не ссылается». */
  async function startInbound(index: number) {
    const path = project();
    if (mini || !path || !isDocument(index)) return;
    dropOverlay();
    const id = ++inboundEpoch;
    inboundView = { center: index, state: "loading", sources: [], known: true, error: "" };
    schedule();
    try {
      const reply = await loadLinks(path, slice.nodes[index].path);
      if (id !== inboundEpoch || path !== project()) return;
      inboundView = { center: index, state: "ready", sources: reply.incoming, known: reply.known, error: "" };
    } catch (error) {
      if (id !== inboundEpoch || path !== project()) return;
      inboundView = { center: index, state: "error", sources: [], known: true, error: error instanceof Error ? error.message : String(error) };
    }
    schedule();
  }

  /** В подграф и из подграфа: запрос и неразрешённая ссылка подграфом не становятся. */
  function toggleMark(index: number) {
    if (mini || slice.nodes[index]?.kind === "query" || slice.nodes[index]?.ghost) return;
    const next = new Set(marks);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    marks = next;
    schedule();
  }

  function clearMarks() {
    marks = new Set();
    schedule();
  }

  /** «Выбрать весь локальный граф»: отмечает документы показанного локального вида. */
  function markLocal() {
    if (!localShape) return;
    marks = new Set([...marks, ...localShape.depthOf.keys()]);
    schedule();
  }

  /** Документы подграфа: чанк сводится к владельцу, повторы убираются (пути от корня проекта). */
  const subgraphDocs = $derived.by(() => {
    const found = new Set<string>();
    for (const index of marks) {
      const n = slice.nodes[index];
      if (!n || n.kind === "query" || n.ghost) continue;
      const owner = n.kind === "chunk" ? slice.nodes[n.owner] : n;
      if (owner?.path) found.add(owner.path);
    }
    return [...found];
  });

  /** Документы подграфа в путях от корня документации: область «Контекста задачи». */
  const subgraphFiles = $derived.by(() => {
    const found = new Set<string>();
    for (const index of marks) {
      const n = slice.nodes[index];
      if (!n || n.kind === "query" || n.ghost) continue;
      const owner = n.kind === "chunk" ? slice.nodes[n.owner] : n;
      if (owner?.docsPath) found.add(owner.docsPath);
    }
    return [...found];
  });

  /** «Искать в подграфе»: область поиска заменяется документами подграфа, фокус уходит в поле поиска; поиск не запускается. */
  function searchInSubgraph() {
    const result = graphScope.apply(subgraphDocs);
    if (!result.ok) {
      notice = result.reason;
      return;
    }
    app.flash(`Область поиска: ${documents(result.documents)} из графа${result.skipped ? `; ${result.skipped} исключено: удалены или вне проекта` : ""}`);
  }

  function runAction(id: ActionId) {
    const n = selectedNode;
    if (!n || n.kind !== "document") return;
    if (id === "nearby") startLocal(n.index);
    else if (id === "inbound") void startInbound(n.index);
    else if (id === "path") startPath(n.index);
    else if (id === "impact") startImpact(n.index);
  }

  // ---------- Действия смыслового слоя (2.3.8): «Что затронет правка», «Смысловой путь», «Анализ».

  const semBase = (kind: SemanticKind): SemanticState => ({ kind, center: null, to: null, state: "loading", error: "", index: 0, structural: false, grouping: "communities", topic: null, section: "isolates" });
  const scopeNow = (): Scope => ({ modules: [...app.scope.modules], files: [...app.scope.files] });
  const docIndex = (id: string): number | null => {
    const i = store.indexOf(id);
    return i !== undefined && slice.visibleDocs.has(i) ? i : null;
  };

  /** Запускает действие: старый ответ, пришедший после нового действия или смены проекта, отбрасывается. */
  async function runSem(next: SemanticState, job: () => Promise<Partial<SemanticState>>) {
    const path = project();
    if (!path) return;
    const id = ++semEpoch;
    sem = { ...next, state: "loading", error: "" };
    schedule();
    try {
      const patch = await job();
      if (id !== semEpoch || path !== project() || !sem) return;
      sem = { ...sem, ...patch, state: "ready", error: "" };
    } catch (error) {
      if (id !== semEpoch || path !== project() || !sem) return;
      sem = { ...sem, state: "error", error: semanticError(error) };
    }
    schedule();
  }

  /** «Что затронет правка»: сначала сущности документа в смысловом слое, затем документированные зависимости от них; ссылки-соседи — отдельной группой, без смысловой оценки. */
  function startImpact(index: number) {
    const path = project();
    const n = slice.nodes[index];
    if (mini || !path || !isDocument(index)) return;
    dropOverlay();
    void runSem({ ...semBase("impact"), center: index }, async () => {
      const roots = entityRoots(await semanticQuery(path, entitiesRequest(n.docsPath)));
      if (!roots.length) return { impact: emptyImpact() };
      return { impact: digestImpact(await semanticQuery(path, impactRequest(roots, scopeNow())), n.id, roots.length) };
    });
  }

  /** «Смысловой путь» между двумя выбранными документами; карта путей по ссылкам остаётся под ним и возвращается кнопкой. */
  function startMeaning(structural = false) {
    const path = project();
    const view = pathView;
    if (mini || !path || !view || view.to === null) return;
    const from = slice.nodes[view.from];
    const to = slice.nodes[view.to];
    void runSem({ ...semBase("meaning-path"), center: view.from, to: view.to, structural }, async () => ({ meaning: digestMeaningPaths(await semanticQuery(path, meaningPathRequest(from, to, structural, scopeNow()))) }));
  }

  function backToMapPath() {
    semEpoch++;
    sem = null;
    schedule();
  }

  function shiftMeaning(delta: number) {
    const count = sem?.meaning?.paths.length ?? 0;
    if (!sem || count < 2) return;
    sem = { ...sem, index: (sem.index + delta + count) % count };
    schedule();
  }

  /** «Контекст задачи»: форма в инспекторе; область — поиска или подграф (передаётся областью документов, `context.roots` в контракте v1 нет). */
  function openContext(fromSubgraph = false) {
    if (mini) return;
    dropOverlay();
    popover = null;
    ctxSubgraph = fromSubgraph && subgraphFiles.length > 0;
    if (!ctxQuery.trim()) ctxQuery = app.query.trim();
    sem = { ...semBase("context"), state: "form" };
    schedule();
  }

  function runContext() {
    const path = project();
    const current = sem;
    if (!path || !current || current.kind !== "context" || !ctxQuery.trim()) return;
    const scope: Scope = ctxSubgraph && subgraphFiles.length ? { modules: [], files: subgraphFiles } : scopeNow();
    void runSem(current, async () => ({ context: digestContext(await semanticQuery(path, contextRequest(ctxQuery, ctxProfile, ctxBudget, scope))) }));
  }

  /** «Обзор тем»: темы проекта наложением номеров на документы; перекладка карты в свёрнутые группы не делается. */
  function openTopics(grouping: Grouping = "communities") {
    const path = project();
    if (mini || !path) return;
    dropOverlay();
    popover = null;
    void runSem({ ...semBase("topics"), grouping }, async () => ({ topics: digestTopics(await semanticQuery(path, topicsRequest(grouping, scopeNow())), grouping) }));
  }

  function pickTopic(topic: number | null) {
    if (!sem) return;
    sem = { ...sem, topic: sem.topic === topic ? null : topic };
    schedule();
  }

  function markTopic(topic: Topic) {
    const found = topic.members.map(docIndex).filter((i): i is number => i !== null);
    if (!found.length) {
      notice = "Документов этой темы нет на карте: сузьте или расширьте область поиска.";
      return;
    }
    marks = new Set([...marks, ...found]);
    schedule();
  }

  /** Хабы считаются по числу ссылок на карте: структура, а не важность. */
  function hubDocs(): { id: string; label: string; links: number }[] {
    const degree = new Map<number, number>();
    for (const e of slice.edges) {
      if (e.kind !== "markdown_link") continue;
      degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
      degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
    }
    return [...degree].filter(([i, d]) => d >= 3 && isDocument(i)).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 5).map(([i, d]) => ({ id: slice.nodes[i].id, label: slice.nodes[i].label, links: d }));
  }

  /** «Аудит связей»: три прохода `explore`; находки одного прохода не пропадают из-за ошибки другого. Это не экран аудитов (Т-36). */
  function openAudit() {
    const path = project();
    if (mini || !path) return;
    dropOverlay();
    popover = null;
    void runSem(semBase("audit"), async () => {
      const passes: AuditPass[] = await Promise.all(
        auditRequests(scopeNow()).map(async (request): Promise<AuditPass> => {
          try {
            return { ok: true, reply: await semanticQuery(path, request) };
          } catch (error) {
            return { ok: false, error: semanticError(error) };
          }
        }),
      );
      const failed = passes.find((p) => !p.ok);
      if (failed && passes.every((p) => !p.ok)) throw new Error(failed.ok ? "" : failed.error);
      return { audit: digestAudit(passes, hubDocs()) };
    });
  }

  /** «Повторить» после ошибки или устаревшего ответа: то же действие с теми же параметрами. */
  function retrySem() {
    const s = sem;
    if (!s) return;
    if (s.kind === "impact" && s.center !== null) startImpact(s.center);
    else if (s.kind === "meaning-path") startMeaning(s.structural);
    else if (s.kind === "context") runContext();
    else if (s.kind === "topics") openTopics(s.grouping);
    else if (s.kind === "audit") openAudit();
  }

  function selectDocument(id: string) {
    const i = docIndex(id);
    if (i === null) notice = "Документа нет на карте: он вне области поиска или не показан.";
    else select({ type: "node", index: i });
  }

  function pickAuditSection(id: AuditSection["id"]) {
    if (!sem) return;
    sem = { ...sem, section: id };
    schedule();
  }

  /** Основание ответа: документ открывается на строках цитаты, если не изменился после снимка графа. */
  function openProof(proof: Proof) {
    if (!proof.path) return;
    void app.openDocument({ path: proof.path, title: proof.title, first_line: proof.firstLine, last_line: proof.lastLine, expectedRevision: proof.revision });
  }

  /** Ссылки-соседи документа влияния: документы карты, связанные с ним явной ссылкой в любую сторону; зависимостью не считаются. */
  const impactNeighbours = $derived.by(() => {
    const s = sem;
    if (s?.kind !== "impact" || s.center === null) return [] as number[];
    const center = s.center;
    const found = new Set<number>();
    for (const e of slice.edges) {
      if (e.kind !== "markdown_link") continue;
      if (e.a === center) found.add(e.b);
      else if (e.b === center) found.add(e.a);
    }
    const affected = new Set([...(s.impact?.documents.keys() ?? [])].map(docIndex));
    return [...found].filter((i) => slice.visibleDocs.has(i) && isDocument(i) && !affected.has(i)).sort((a, b) => label(a).localeCompare(label(b)));
  });

  /** Наложение действия на карту: подписи на документах, слабые (косвенные, соседи) — пунктирным кольцом. Пустое наложение не включается: оно приглушило бы всю карту. */
  function semanticOverlay(): { nodes: Map<number, string>; edges: Set<number>; weak: Set<number> } | undefined {
    const s = sem;
    if (!s || s.state !== "ready") return undefined;
    const nodes = new Map<number, string>();
    const weak = new Set<number>();
    const put = (id: string, badge: string, isWeak = false) => {
      const i = docIndex(id);
      if (i === null) return;
      if (!nodes.has(i)) nodes.set(i, badge);
      if (isWeak) weak.add(i);
    };
    if (s.kind === "impact" && s.impact && s.center !== null) {
      nodes.set(s.center, "");
      for (const [id, depth] of s.impact.documents) put(id, String(depth), depth > 1);
      for (const i of impactNeighbours) if (!nodes.has(i)) {
        nodes.set(i, "");
        weak.add(i);
      }
    } else if (s.kind === "meaning-path" && s.meaning) {
      const path = s.meaning.paths[Math.min(s.index, s.meaning.paths.length - 1)];
      if (path) for (const [id, step] of pathDocuments(path)) put(id, step);
    } else if (s.kind === "context" && s.context) {
      for (const [id, badge] of s.context.documents) put(id, badge);
    } else if (s.kind === "topics" && s.topics) {
      for (const t of s.topics.topics) if (s.topic === null || s.topic === t.number) for (const id of t.members) put(id, String(t.number));
    } else if (s.kind === "audit" && s.audit) {
      const section = s.audit.sections.find((x) => x.id === s.section);
      const counts = new Map<string, number>();
      for (const f of section?.findings ?? []) for (const id of f.documents) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const [id, count] of counts) put(id, section?.id === "unresolved" ? String(count) : "");
    }
    return nodes.size ? { nodes, edges: new Set<number>(), weak } : undefined;
  }

  /** Строка списка «Кто ссылается»: источник открывается на строке ссылки, в том числе вне карты. */
  function openInbound(source: IncomingLink) {
    const line = source.lines[0] ?? 0;
    void app.openDocument({ path: source.path, title: linkTitle(source.title, source.path), first_line: line, last_line: line });
  }

  const onMapIndex = (path: string): number | null => {
    const found = visibleNodes().find((n) => n.kind === "document" && n.path === path);
    return found ? found.index : null;
  };

  function pin(index: number) {
    const on = layout?.togglePin(index);
    notice = on ? "Узел закреплён: останется на месте при движении и перетаскивании других." : "Закрепление снято.";
    revision++;
    schedule();
  }

  /** Открывает источник: документ целиком, диапазон чанка или строку, где стоит ссылка. */
  function openSource(index: number, line?: number, focus?: boolean) {
    const n = slice.nodes[index];
    const result = query?.results.find(r => r.node === index);
    if (result?.status === "deleted_since_search" || result?.status === "unavailable") return;
    // Документ может закрыть собой карту: по просьбе вызывающего фокус получает его заголовок.
    const focused = focus ? { focus } : {};
    if (result?.status === "changed_since_search") { void app.openDocument({ path: n.path, title: n.label, first_line: 0, last_line: 0, expectedRevision: n.revision, ...focused }); return; }
    const first = line ?? (n.kind === "chunk" ? n.firstLine : 0);
    const last = line ?? (n.kind === "chunk" ? n.lastLine : 0);
    void app.openDocument({ path: n.path, title: n.kind === "chunk" ? label(n.owner) : n.label, first_line: first, last_line: last, expectedRevision: slice.nodes[n.owner]?.revision, ...focused });
  }

  /** Из мини-графа: полный граф вкладкой, в нём — тот же узел выбранным. */
  function openFull(index?: number) {
    if (index !== undefined) app.graphFocus = slice.nodes[index].id;
    app.view = "graph";
  }

  /** «Обновить граф» / «Продолжить» / «Повторить»: запуск построения выбранного слоя. */
  async function startBuild() {
    const path = project();
    if (!path) return;
    try {
      await startGraphBuild(path, buildLayer);
      app.flash("Задание графа принято");
      statusFastUntil = Date.now() + STATUS_SETTLE_MS;
      await refreshStatus();
    } catch (error) {
      app.flash(error instanceof Error ? error.message : String(error), true);
    }
  }

  /** «Остановить построение»: останавливает только идущее задание, автообновление будущих изменений не выключается (OQ-190). */
  async function stopBuild() {
    const path = project();
    const job = status?.active_job;
    if (!path || !job) return;
    try {
      await stopGraphBuild(path, job);
      app.flash("Остановка запрошена; исход появится в состоянии графа");
      statusFastUntil = Date.now() + STATUS_SETTLE_MS;
      await refreshStatus();
    } catch (error) {
      app.flash(error instanceof Error ? error.message : String(error), true);
    }
  }

  const findQuery = () => findText.trim().toLowerCase();

  /** Совпадения поиска узла: без изолятов фильтра «без связей», которые добавляет `markedNodes`. */
  function findMatches(): PNode[] {
    const q = findQuery();
    return q ? (layout?.nodes.filter((n) => n.node.label.toLowerCase().includes(q)) ?? []) : [];
  }

  function findCounter(): string {
    void revision;
    const total = findMatches().length;
    if (!total) return "не найдено";
    return findKey === findQuery() ? `${(findAt % total) + 1} из ${total}` : String(total);
  }

  function runFind(event: KeyboardEvent) {
    if (event.key !== "Enter") return;
    const found = findMatches();
    if (pathView && pathView.to === null) {
      const doc = found.find((n) => n.node.kind === "document" && n.index !== pathView!.from);
      if (doc) pickPathEnd(doc.index);
      return;
    }
    if (!found.length) return;
    const q = findQuery();
    findAt = findKey === q ? (findAt + 1) % found.length : 0;
    findKey = q;
    const index = found[findAt].index;
    // Сначала выбор, потом камера: выбор пользователя отменяет прежний отложенный фокус.
    select({ type: "node", index });
    focusNode(index);
  }

  // Загрузка среза. Каждый ответ полный для области, пределов и раскрытых документов; ответ чужого проекта отбрасывается.
  type Reason = "open" | "expand" | "more" | "refresh";

  async function load(reason: Reason) {
    const path = project();
    if (!path || !layout) return;
    const id = ++epoch;
    loading = true;
    const request = {
      scope: $state.snapshot(app.scope),
      limits,
      expanded: Object.entries(expanded).map(([index, shown]) => ({ document: store.nodes[Number(index)].id, shown })),
      snapshot: reason === "open" || reason === "refresh" ? null : (slice.snapshot || null),
    };
    try {
      const server = await loadPhysical(path, request);
      if (id !== epoch || path !== project()) return;
      const edgeKey = selectedEdgeKey();
      base = store.apply(server);
      compose();
      loaded = true;
      loadError = "";
      loadErrorKind = "";
      // Документ локального вида, пути или входящих мог исчезнуть из области: такое действие снимается.
      if (localView && !slice.visibleDocs.has(localView.center)) { localView = null; generalState = null; }
      if (pathView && (!slice.visibleDocs.has(pathView.from) || (pathView.to !== null && !slice.visibleDocs.has(pathView.to)))) pathView = null;
      if (inboundView && !slice.visibleDocs.has(inboundView.center)) dropOverlay();
      if (sem && ((sem.center !== null && !slice.visibleDocs.has(sem.center)) || (sem.to !== null && !slice.visibleDocs.has(sem.to)))) dropOverlay();
      // Раскрытый документ мог исчезнуть из области или потерять чанки: раскрытие без узлов не держим.
      const alive = Object.fromEntries(Object.entries(expanded).filter(([index]) => chunksOfDoc(Number(index)).length > 0 && slice.visibleDocs.has(Number(index))));
      if (Object.keys(alive).length !== Object.keys(expanded).length) expanded = alive;
      const picked = selected;
      if (picked?.type === "node" && !visibleNodes().some((n) => n.index === picked.index)) selected = null;
      else if (picked?.type === "edge") selected = edgeKey ? findEdge(edgeKey) : null;
      rebuild(reason === "open" ? 0.9 : 0.45, reason === "open");
    } catch (error) {
      if (id !== epoch || path !== project()) return;
      if (error instanceof BarsError && error.kind === "snapshot_expired") {
        loading = false;
        await load("refresh");
        return;
      }
      loadError = error instanceof Error ? error.message : String(error);
      loadErrorKind = error instanceof BarsError ? (error.kind ?? "") : "";
      if (reason === "open" || reason === "refresh") {
        base = emptySlice();
        slice = base;
        query = null;
        loaded = true;
        rebuild(0.5, true);
      }
    } finally {
      if (id === epoch) loading = false;
    }
  }

  async function refreshStatus() {
    clearTimeout(statusTimer);
    if (disposed || hidden || !app.windowVisible) return;
    if (statusPending) { statusAgain = true; return; }
    const path = project();
    if (!path) return;
    statusPending = true;
    try {
      const value = await graphStatus(path);
      if (path !== project()) return;
      status = value;
      const ready = !!value.snapshot;
      const changed = !!value.snapshot && value.snapshot !== slice.snapshot;
      if (query && changed && !queryLoading) void requestQuery(false, true);
      if (!query && ready && !loading && (changed || (loadError && loadErrorKind === "graph_not_ready"))) void load(slice.snapshot ? "refresh" : "open");
    } catch {
      // Состояние графа не прочиталось: срез и его ошибка остаются на экране.
    } finally {
      statusPending = false;
      if (statusAgain) { statusAgain = false; void refreshStatus(); }
      else scheduleStatus();
    }
  }

  /** Следующее чтение состояния; у скрытой панели таймера нет, его вернёт появление на экране. */
  function scheduleStatus() {
    clearTimeout(statusTimer);
    if (disposed || hidden || !app.windowVisible) return;
    const fast = buildControls(status).building || Date.now() < statusFastUntil;
    statusTimer = setTimeout(() => void refreshStatus(), fast ? STATUS_ACTIVE_MS : STATUS_IDLE_MS);
  }

  function resetFor(path: string | null) {
    epoch++;
    queryEpoch++;
    queryBuilt = null;
    generalState = null;
    packageIndex = null;
    queryError = "";
    queryLoading = false;
    layout?.destroy();
    layout = new Layout();
    layout.hold(hidden);
    layout.paced = true;
    layout.onPositions = onPositions;
    layout.setForces($state.snapshot(settings.forces) as Forces);
    store = new SliceStore();
    base = emptySlice();
    slice = base;
    query = null;
    queryKey = "";
    queryOff = "";
    expanded = {};
    localView = null;
    marks = new Set();
    dropOverlay();
    selected = null;
    loaded = false;
    openedOnObject = false;
    loading = false;
    loadError = "";
    loadErrorKind = "";
    status = null;
    fitted = false;
    stopped = false;
    awaitingLayout = false;
    painted = false;
    pendingFocus = null;
    limits = { ...INITIAL_LIMITS };
    if (!path) return;
    void load("open");
    void refreshStatus();
  }

  // Данные для разметки.
  /** Пути ищутся по связям, которые сейчас видны: режим, порог и (в локальном виде) показанные узлы. */
  const pathEdges = $derived.by(() => {
    const shown = new Set(visibleNodes().map((n) => n.index));
    return navEdges.filter((e) => shown.has(e.a) && shown.has(e.b) && (!localShape || localShape.edgeIds.has(e.id)));
  });
  const paths = $derived.by<MapPath[]>(() => (pathView && pathView.to !== null ? mapPaths(adjacency(pathEdges, pathView.directed), pathView.from, pathView.to) : []));
  const currentPath = $derived(paths.length && pathView ? paths[Math.min(pathView.index, paths.length - 1)] : null);
  const stepWord = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? "шаг" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "шага" : "шагов");
  const overlay = $derived.by<{ nodes: Map<number, string>; edges: Set<number>; weak?: Set<number> } | undefined>(() => {
    if (sem) return semanticOverlay();
    if (pathView) {
      if (pathView.to === null) return { nodes: new Map([[pathView.from, ""]]), edges: new Set() };
      if (!currentPath) return undefined;
      return { nodes: new Map(currentPath.nodes.map((n, i) => [n, String(i + 1)])), edges: new Set(currentPath.steps.map((s) => s.edge.id)) };
    }
    if (inboundView?.state === "ready") {
      const nodes = new Map<number, string>([[inboundView.center, ""]]);
      for (const s of inboundView.sources) {
        const index = onMapIndex(s.path);
        if (index !== null) nodes.set(index, "");
      }
      const edges = new Set(navEdges.filter((e) => e.kind === "markdown_link" && e.b === inboundView!.center && nodes.has(e.a)).map((e) => e.id));
      return { nodes, edges };
    }
    return undefined;
  });
  const selectedNode = $derived(selected?.type === "node" ? slice.nodes[selected.index] : null);
  const selectedEdge = $derived(selected?.type === "edge" ? slice.edges[selected.id] : null);
  const connections = $derived.by(() => {
    void revision;
    const sel = selected;
    if (sel?.type !== "node" || !layout) return [] as { edge: GEdge; other: number }[];
    return layout.links
      .filter((l) => kinds[l.edge.kind] && (l.source.index === sel.index || l.target.index === sel.index))
      .map((l) => ({ edge: l.edge, other: l.source.index === sel.index ? l.target.index : l.source.index }))
      .sort((a, b) => b.edge.s - a.edge.s);
  });
  const springOfSelected = $derived.by(() => {
    void revision;
    return selected?.type === "edge" ? layout?.links.find((l) => l.edge.id === (selected as { id: number }).id)?.k ?? null : null;
  });
  const counts = $derived.by(() => {
    void revision;
    const result: Record<EdgeKind, number> = { markdown_link: 0, document_similarity: 0, chunk_similarity: 0, query_result: 0 };
    const nodes = new Set(visibleNodes().map((n) => n.index));
    for (const e of slice.edges) if (nodes.has(e.a) && nodes.has(e.b) && !(mini && e.kind === "chunk_similarity") && passes(e)) result[e.kind]++;
    return result;
  });
  const totalCounts = $derived.by(() => {
    const result: Record<EdgeKind, number> = { markdown_link: 0, document_similarity: 0, chunk_similarity: 0, query_result: 0 };
    const nodes = new Set(visibleNodes().map((n) => n.index));
    for (const e of slice.edges) if (nodes.has(e.a) && nodes.has(e.b)) result[e.kind]++;
    return result;
  });
  const pinnedSel = $derived.by(() => {
    void revision;
    return selectedNode ? (layout?.get(selectedNode.index)?.pinned ?? false) : false;
  });
  const isolates = $derived.by(() => {
    void revision;
    return layout?.nodes.filter((n) => n.degree === 0).length ?? 0;
  });
  const rows = $derived.by(() => {
    void revision;
    const q = listFilter.trim().toLowerCase();
    return (layout?.nodes ?? visibleNodes().map((node) => ({ index: node.index, node, degree: 0 }) as PNode))
      .filter((n) => (!q || n.node.label.toLowerCase().includes(q) || (n.node.path ?? "").toLowerCase().includes(q)) && (!isolatesOnly || n.degree === 0))
      .sort((a, b) => b.degree - a.degree || a.node.label.localeCompare(b.node.label));
  });
  const layerIssues = $derived(loaded && !loadError ? EDGE_KINDS.filter((k) => slice.layers[k].state !== "ready" && (k !== "chunk_similarity" || shownChunks > 0)) : []);

  const sampleS = [0.5, 0.65, 0.8, 0.95];
  const dash = (kind: EdgeKind) => (kind === "chunk_similarity" ? "5 3" : "0");
  const edgeLine = (e: GEdge) => ({ w: widthOf(drawStrength(e)), b: brightnessOf(drawStrength(e)) });
  const reverseLink = (e: GEdge) => (e.kind === "markdown_link" ? slice.edges.find((x) => x.kind === "markdown_link" && x.a === e.b && x.b === e.a) : undefined);
  const edgeTitle = (e: GEdge) => {
    if (e.kind !== "markdown_link") return `${label(e.a)} — ${label(e.b)}`;
    return reverseLink(e) ? `${label(e.a)} и ${label(e.b)} ссылаются друг на друга` : `${label(e.a)} → ${label(e.b)}`;
  };
  const linesText = (e: GEdge) => (e.lines.length ? `строки ${e.lines.slice(0, 8).join(", ")}${e.lines.length > 8 ? "…" : ""}` : "строки неизвестны");
  const CONN_KINDS: EdgeKind[] = [...EDGE_KINDS, "query_result"];
  const originText = (e: GEdge) =>
    e.kind === "query_result"
      ? "Связь запроса с результатом поиска: сила — оценка поиска, а не связь между документами; в Markdown и индекс ничего не записывается."
      : e.kind === "markdown_link"
      ? reverseLink(e)
        ? `Взаимные явные ссылки: «${label(e.a)}» → «${label(e.b)}» (${linesText(e)}) и обратная «${label(e.b)}» → «${label(e.a)}» (${linesText(reverseLink(e)!)}). На карте одна линия со стрелкой на каждом конце; направления хранятся отдельно.`
        : `Явная Markdown-ссылка из «${label(e.a)}» в «${label(e.b)}» (${linesText(e)}); стрелка на конце, куда ведёт ссылка. Сколько раз документ упомянут, на карту не влияет.`
      : e.kind === "document_similarity"
        ? query
          ? "Метод document-centroid-v1: точный косинус готовых документных представлений внутри области поиска; общий kNN не используется."
          : "Метод document-centroid-v1: косинус документных представлений — взвешенного среднего готовых векторов чанков документа. Пара попала в k=5 ближайших хотя бы одного из двух документов при cosine не ниже 0,5."
        : slice.nodes[e.a].owner === slice.nodes[e.b].owner
          ? "Косинус готовых векторов двух чанков одного документа: общий владелец, не новое межфайловое знание."
          : "Косинус готовых векторов двух чанков; kNN k=5, tau=0.5, неориентированная пара.";
  const modeCount = (m: Mode) => modeKinds(m).reduce((sum, k) => sum + counts[k], 0);
  const modeTotal = (m: Mode) => modeKinds(m).reduce((sum, k) => sum + totalCounts[k], 0);
  const modeLayer = (m: Mode) => modeKinds(m).map((k) => ({ kind: k, layer: slice.layers[k] })).find((x) => x.layer.state !== "ready" && (x.kind !== "chunk_similarity" || shownChunks > 0));
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const nodeCount = $derived.by(() => {
    void revision;
    return layout?.nodes.length ?? 0;
  });
  const linkCount = $derived.by(() => {
    void revision;
    return layout?.links.length ?? 0;
  });
  const graphNotReady = $derived(loadErrorKind === "graph_not_ready");
  const controls = $derived(buildControls(status));
  const building = $derived(controls.building);
  let buildLayer = $state("all");
  const selectedKind = $derived(selectedNode ? selectedNode.kind : null);

  onMount(() => {
    mini = !!host.closest(".mini");
    palette = readPalette(host);
    settings = project() ? loadSettings(project()!, panelKind()) : defaultSettings();
    mounted = true;
    hostObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(([entry]) => {
      const w = Math.floor(entry.contentRect.width);
      const h = Math.floor(entry.contentRect.height);
      const top = stage.offsetTop;
      // Размер панели меняет окно просмотра, но не вписывает граф заново. Ширина та же — значит, по высоте
      // могла измениться полоса над картой; смена ширины центрирует, как смена размера окна.
      if (fitted) cam = { ...cam, x: cam.x + (w - size.w) / 2, y: cam.y + (w === size.w ? verticalShift({ h: size.h, top: stageTop }, { h, top }) : (h - size.h) / 2) };
      size = { w, h };
      stageTop = top;
      if (!fitted && w > 1 && h > 1 && layout?.nodes.length) {
        fit(true);
      }
      applyFocus();
      // Тот же кадр: смена размера холста не должна показывать пустую карту. Физику это не будит.
      if (!hidden) paint();
      schedule();
    });
    hostObserver?.observe(stage);
    themeObserver = new MutationObserver(() => {
      palette = readPalette(host);
      schedule();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
    io = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      onVisibility();
    });
    io?.observe(host);
    document.addEventListener("visibilitychange", onVisibility);
  });

  function onVisibility() {
    const was = hidden;
    hidden = !intersecting || !app.windowVisible;
    layout?.hold(hidden);
    if (hidden && raf) { cancelAnimationFrame(raf); raf = 0; }
    if (hidden) clearTimeout(statusTimer);
    else {
      schedule();
      if (was) void refreshStatus();
    }
  }

  // Ревизия индекса проекта из снимка окна: сменилась — состояние графа читается сразу, своих запросов ради этого нет.
  const indexMark = $derived(app.status?.updated_at ?? null);
  let seenIndexMark: string | null = null;
  $effect(() => {
    const mark = indexMark;
    untrack(() => {
      if (seenIndexMark && mark && mark !== seenIndexMark) void refreshStatus();
      seenIndexMark = mark;
    });
  });

  $effect(() => {
    void app.windowVisible;
    untrack(onVisibility);
  });

  onDestroy(() => {
    epoch++;
    queryEpoch++;
    if (raf) cancelAnimationFrame(raf);
    disposed = true;
    clearTimeout(statusTimer);
    hostObserver?.disconnect();
    themeObserver?.disconnect();
    io?.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    layout?.destroy();
    layout = null;
  });

  // Смена проекта или области: новая модель, позиции, камера и раскрытия прежнего среза не переносятся.
  $effect(() => {
    const path = projectPath;
    void scopeKey;
    if (!mounted) return;
    untrack(() => {
      if (path) settings = loadSettings(path, panelKind());
      resetFor(path);
    });
  });
  $effect(() => {
    const snapshot = $state.snapshot(settings);
    const path = projectPath;
    if (mounted && path) untrack(() => saveSettings(path, panelKind(), snapshot));
  });
  // Из мини-графа: «В графе» выбирает узел в полном графе.
  $effect(() => {
    const id = app.graphFocus;
    void query;
    void revision;
    if (!id || mini || !loaded || app.graphShowQuery || queryLoading) return;
    untrack(() => {
      const index = slice.nodes.find(n => n.id === id || n.path === id)?.index;
      if (index === undefined || !layout?.get(index)) return;
      app.graphFocus = null;
      selected = { type: "node", index };
      focusNode(index);
      schedule();
    });
  });
  // Открытие вкладки на объекте: если есть открытый документ и нет ни завершённого поиска, ни перехода из мини-графа,
  // полный граф один раз выбирает этот документ и центрирует камеру. Вид запроса и «Общий вид» остаются прежними (OQ-204).
  $effect(() => {
    void revision;
    if (mini || !loaded || loadError || openedOnObject || loading || queryLoading) return;
    untrack(() => {
      if (app.graphFocus || app.graphShowQuery || queryInput() || query) { openedOnObject = true; return; }
      const path = app.activeDocument;
      const index = path ? base.nodes.find((n) => n.kind === "document" && n.path === path && base.visibleDocs.has(n.index))?.index : undefined;
      if (index !== undefined && !layout?.get(index)) return;
      openedOnObject = true;
      if (index === undefined) return;
      selected = { type: "node", index };
      focusNode(index);
      schedule();
    });
  });
  // Мини-граф: другой активный документ или другая глубина — локальный граф раскладывается с нуля и вписывается.
  $effect(() => {
    void focusIndex;
    void settings.depth;
    if (!mounted || !mini) return;
    untrack(() => {
      if (!loaded || loadError || query) return;
      selected = null;
      rebuild(0.9, true);
    });
  });
  // Вид запроса следует за сессией поиска окна: включается после каждого завершённого поиска и выключается, когда поиск сброшен.
  $effect(() => {
    void app.results;
    void app.displayed;
    void app.searching;
    void app.searchError;
    void loaded;
    void loadError;
    if (!mounted) return;
    untrack(syncQuery);
  });
  // «Открыть связи и основания» из выдачи: вид запроса включается снова, даже если из него вышли в общий вид.
  $effect(() => {
    if (!app.graphShowQuery || mini || !loaded || loadError) return;
    untrack(() => {
      app.graphShowQuery = false;
      const input = queryInput();
      if (!input) return;
      queryKey = input.id;
      if (!query || queryOff) enterQuery();
      else { packageIndex = app.graphPackage; app.graphPackage = null; schedule(); }
    });
  });
  $effect(() => {
    void selected;
    void findText;
    void isolatesOnly;
    schedule();
  });
</script>

{#snippet proofList(proofs: Proof[])}
  {#each proofs as p (p.id)}
    <div class="proof">
      <q>{p.quote}</q>
      <small>{p.path ? `${p.path}, ` : ""}строки {p.firstLine}–{p.lastLine}</small>
      {#if p.path}<button class="inline" onclick={() => openProof(p)}>Открыть основание</button>{/if}
    </div>
  {/each}
{/snippet}
{#snippet semNotes(lines: string[], hint = "")}
  {#each lines.filter(hasRussian) as line (line)}<p class="hint" title={[hint, line].filter(Boolean).join(" · ")}>{graphNote(line).text}</p>{/each}
{/snippet}
{#snippet semStatus()}
  {#if sem?.state === "loading"}
    <p class="hint" role="status">Читаем смысловой слой…</p>
  {:else if sem?.state === "error"}
    <p class="hint" role="alert">{sem.error}</p>
    <div class="actions"><button class="act" onclick={retrySem}>Повторить</button></div>
  {/if}
{/snippet}
{#snippet impactGroup(title: string, entries: ImpactEntry[])}
  {#if entries.length}
    <h4>{title} · {entries.length}</h4>
    <ul class="conns rich">
      {#each entries as e, i (`${title}${i}`)}
        <li>
          <span class="name" title={e.label}>{e.label}</span>
          {#each e.steps as step, j (j)}
            <small title={step.hint}>Шаг {j + 1}: {step.sentence}</small>
            <small>{step.forward ? "ход по направлению утверждения" : "ход против направления утверждения"}{step.negative ? " · в источнике отрицание" : ""}</small>
            {#each step.conditions as c, k (k)}<small>условие: {c}</small>{/each}
            {@render proofList(step.proofs)}
          {/each}
          <small>проверить описание</small>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

<!-- Под локальным графом его полоса уже несёт «Общий вид»: наложение закрывает только себя. -->
{#snippet closeOverlay()}
  {#if localView}
    <button class="more" onclick={() => { dropOverlay(); schedule(); }}>Закрыть</button>
  {:else}
    <button class="more" onclick={goGeneral}>Общий вид</button>
  {/if}
{/snippet}

{#snippet forcesForm()}
  {#if mini}
    <h4>Локальный граф</h4>
    <label class="opt slider" title="Соседи открытого документа (1) или и соседи соседей (2)"><span>Глубина</span><input type="range" min="1" max="2" step="1" aria-label="Глубина локального графа" bind:value={settings.depth} /><b>{settings.depth}</b></label>
  {/if}
  {#if mode !== "links"}
    <h4>Связи по смыслу</h4>
    <label class="opt thr-row" title="Показывать близость не слабее выбранной силы s. Сила остальных рёбер не меняется.">
      <span>Сила от</span><input type="range" min="0.5" max="0.95" step="0.01" aria-label="Порог показа близости" bind:value={settings.minS} oninput={onThreshold} /><b>{minS.toFixed(2)}</b>
    </label>
  {/if}
  <h4>Раскладка</h4>
  <label class="opt slider" title="Насколько сильно связи сближают узлы"><span>Притяжение связей</span><input type="range" min={FORCE_RANGE.link.min} max={FORCE_RANGE.link.max} step={FORCE_RANGE.link.step} aria-label="Притяжение по связям" bind:value={settings.forces.link} oninput={applyForces} /><b>×{forces.link.toFixed(2)}</b></label>
  <label class="opt slider" title="Насколько узлы расталкивают друг друга"><span>Отталкивание</span><input type="range" min={FORCE_RANGE.repel.min} max={FORCE_RANGE.repel.max} step={FORCE_RANGE.repel.step} aria-label="Отталкивание узлов" bind:value={settings.forces.repel} oninput={applyForces} /><b>×{forces.repel.toFixed(2)}</b></label>
  <label class="opt slider" title="Все узлы слегка тянутся к общему центру; документы без связей стоят кольцом вокруг карты"><span>Общее притяжение</span><input type="range" min={FORCE_RANGE.gravity.min} max={FORCE_RANGE.gravity.max} step={FORCE_RANGE.gravity.step} aria-label="Общее притяжение узлов" bind:value={settings.forces.gravity} oninput={applyForces} /><b>×{forces.gravity.toFixed(2)}</b></label>
  <label class="opt slider" title="Расстояние между связанными документами: меняет масштаб всей карты"><span>Длина связи</span><input type="range" min={FORCE_RANGE.length.min} max={FORCE_RANGE.length.max} step={FORCE_RANGE.length.step} aria-label="Длина связи" bind:value={settings.forces.length} oninput={applyForces} /><b>{forces.length}</b></label>
  <button class="reset" onclick={resetForces}>По умолчанию</button>
  <p class="hint">Меняет движение узлов, а не силу связи: толщина, яркость и значения s прежние.</p>
  {#if !mini}
    <h4>Обновление графа</h4>
    <label class="opt" title="Какой слой перестраивает кнопка «Обновить граф»"><span>Слой</span><select aria-label="Слой для обновления" bind:value={buildLayer} disabled={building}><option value="all">Все слои</option><option value="structure">Структура</option><option value="semantic">Отношения</option><option value="similarity">Близость</option></select></label>
    <button class="reset" aria-expanded={legendOpen} disabled={offMap} title={offMap ? OFF_MAP : undefined} onclick={() => { legendOpen = !legendOpen; focusLegend = legendOpen; popover = null; }}>Легенда и шкала силы</button>
    <details class="facts">
      <summary>Сведения</summary>
      <table aria-label="Сведения о графе">
        <tbody>
          <tr><th>Документов</th><td>{slice.docCount} из {slice.totals.documents}</td></tr>
          <tr><th>Разделов раскрыто</th><td>{shownChunks} из {slice.totals.chunks}</td></tr>
          <tr><th>Версия графа</th><td title={slice.snapshot}>{slice.snapshot ? "Получена" : "Ещё не получена"}</td></tr>
          {#each EDGE_KINDS as kind (kind)}<tr><th>{uiLabel("edgeKind", kind).text}</th><td>{kind === "chunk_similarity" && !shownChunks ? "при раскрытии" : counts[kind]}{totalCounts[kind] > counts[kind] ? ` из ${totalCounts[kind]}` : ""} · <span title={uiLabel("layerState", slice.layers[kind].state).hint}>{uiLabel("layerState", slice.layers[kind].state).text}</span></td></tr>{/each}
        </tbody>
      </table>
    </details>
  {/if}
{/snippet}

<div class="pgw" tabindex="-1" bind:this={host} use:commandAdapter={graphCommands()} use:dismiss>
<div class="pg" class:mini role="region" aria-label={mini ? "Мини-граф" : "Физический граф проекта"} data-mode={mode} data-motion={motion} data-nodes={nodeCount} data-links={linkCount} data-loaded={loaded}>
  {#if !mini}
    <div class="top">
    <div class="bar" role="toolbar" aria-label="Управление графом">
      <label class="find">
        <Icon name="search" size={13} width={1.8} />
        <input type="search" placeholder="Найти узел" aria-label="Найти узел графа" bind:value={findText} oninput={() => (findKey = "")} onkeydown={runFind} />
        {#if findText.trim()}<span class="found" role="status">{findCounter()}</span>{/if}
      </label>
      <div class="modes" role="radiogroup" aria-label="Режим связей">
        {#each MODES as m (m)}
          {@const issue = modeLayer(m)}
          {@const on = modeKinds(m).filter((k) => k !== "chunk_similarity" || m === "chunks" || shownChunks > 0)}
          <button class="mode" role="radio" aria-checked={mode === m} disabled={m === "chunks" && !shownChunks} title={m === "chunks" && !shownChunks ? "Раскройте разделы документа, чтобы увидеть близость разделов" : `${issue ? issue.layer.note : uiLabel("graphMode", m).text}. Клавиша M — следующий режим`} onclick={() => setMode(m)}>
            <svg width="22" height="12" viewBox="0 0 22 12" aria-hidden="true">
              {#each on as kind, i (kind)}
                <line x1="1" y1={on.length === 1 ? 6 : 3 + i * 3} x2="18" y2={on.length === 1 ? 6 : 3 + i * 3} stroke={palette?.kindCss[kind] ?? "currentColor"} stroke-width="2" stroke-dasharray={dash(kind)} />
              {/each}
              {#if m === "links"}<path d="M21 6l-5-3v6z" fill={palette?.kindCss.markdown_link ?? "currentColor"} />{/if}
            </svg>
            {uiLabel("graphMode", m).text}
            <b>{m === "chunks" && !shownChunks ? "—" : modeCount(m)}</b>
            {#if issue}<span class="state {issue.layer.state}" title={uiLabel("layerState", issue.layer.state).hint}>{uiLabel("layerState", issue.layer.state).text}</span>{/if}
          </button>
        {/each}
      </div>
      <span class="sep"></span>
      <div class="tools">
        <button aria-label="Уменьшить масштаб" title={offMap ? OFF_MAP : "Уменьшить масштаб"} disabled={offMap} onclick={() => zoomAt(0.8)}><Icon name="minus" size={14} width={1.8} /></button>
        <button aria-label="Увеличить масштаб" title={offMap ? OFF_MAP : "Увеличить масштаб"} disabled={offMap} onclick={() => zoomAt(1.25)}><Icon name="plus" size={14} width={1.8} /></button>
        <button aria-label="Вписать" title={offMap ? OFF_MAP : "Вписать граф в панель (F)"} disabled={offMap} onclick={() => fit()}><Icon name="fit" size={14} width={1.8} /></button>
        <button aria-label={stopped ? "Запустить движение" : "Остановить движение"} aria-pressed={stopped} title={stopped ? "Запустить движение" : "Остановить движение"} onclick={() => setStopped(!stopped)} disabled={reduced}><Icon name={stopped ? "play" : "pause"} size={14} width={1.8} /></button>
        <button aria-label={view === "list" ? "Показать карту" : "Показать списком"} aria-pressed={view === "list"} title={view === "list" ? "Показать карту" : "Показать списком"} onclick={() => (view = view === "list" ? "map" : "list")}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>
        </button>
        <button data-pop-toggle aria-label="Настройки графа" aria-expanded={popover === "settings"} title="Настройки графа: раскладка, порог, слои, легенда, сведения" onclick={() => (popover = popover === "settings" ? null : "settings")}><Icon name="gear" size={14} width={1.8} /></button>
        <button class="analysis-menu" data-pop-toggle bind:this={analysisButton} aria-haspopup="menu" aria-expanded={popover === "analysis"} title="Контекст задачи, обзор тем и аудит связей" onclick={() => (popover = popover === "analysis" ? null : "analysis")}>Анализ ▾</button>
      </div>
    </div>
    <div class="entry-actions" role="group" aria-label="Действия над документом">
      {#if selectedNode}
        <b class="entry-title" title={selectedNode.label}>{selectedNode.label}</b>
        {#each GRAPH_ACTIONS as action (action.id)}
          {@const state = actionState(action, selectedKind)}
          <button class="act" data-action={action.id} disabled={!state.enabled} title={state.reason} onclick={() => runAction(action.id)}>{action.label}</button>
        {/each}
      {:else}
        <span class="entry-hint">{NO_SELECTION_TEXT}</span>
        {#each GRAPH_ACTIONS as action (action.id)}
          <button class="act" data-action={action.id} disabled title={actionState(action, null).reason}>{action.label}</button>
        {/each}
      {/if}
    </div>
    {#if localView || pathView || inboundView || marks.size || sem}
      <div class="qstack">
      {#if localView && localShape}
        <div class="qbar" role="region" aria-label="Локальный граф">
          <b class="qtext" title={label(localView.center)}>Локальный граф «{label(localView.center)}»</b>
          <span class="depth" role="radiogroup" aria-label="Глубина локального графа">Глубина
            {#each Array.from({ length: LOCAL_MAX_DEPTH }, (_, i) => i + 1) as d (d)}
              <button role="radio" aria-checked={localView.depth === d} class:on={localView.depth === d} disabled={localShape.truncated && d > localView.depth} title={localShape.truncated && d > localView.depth ? "Достигнут предел обхода: следующий шаг недоступен" : `Соседи на ${d} шаг${d > 1 ? "а" : ""}`} onclick={() => setLocalDepth(d)}>{d}</button>
            {/each}
          </span>
          <span>связи: {uiLabel("graphMode", mode).text.toLowerCase()} · {counted(localShape.depthOf.size, NODE)} · {counted(localShape.edgeIds.size, LINK)}</span>
          <button class="more ghost" onclick={markLocal} title="Отметить все документы локального графа для поиска в подграфе">Выбрать весь локальный граф</button>
          <button class="more" onclick={goGeneral}>Общий вид</button>
        </div>
        {#if localShape.truncated}
          <div class="banner" role="status">
            <span><b>Достигнут предел обхода:</b> показано {localShape.depthOf.size} из {counted(localShape.known.nodes, OF_NODE)}, {localShape.edgeIds.size} из {counted(localShape.known.edges, OF_LINK)}.</span>
            {#if localView.step < LOCAL_LIMITS.length - 1}<button class="more" onclick={moreLocal}>Показать ещё</button>{:else}<span>Максимум вида: уменьшите глубину или выберите другой режим связей.</span>{/if}
          </div>
        {:else if localShape.depthOf.size <= 1}
          <div class="banner" role="status"><span>В режиме «{uiLabel("graphMode", mode).text}» у документа связей не найдено. Документ остаётся на карте; другой режим может показать соседей.</span></div>
        {/if}
      {/if}
      {#if pathView && sem?.kind !== "meaning-path"}
        <div class="qbar" role="region" aria-label="Путь по карте">
          {#if pathView.to === null}
            <b class="qtext" title={label(pathView.from)}>Путь от «{label(pathView.from)}»</b>
            <span>выберите второй документ: щёлкните его на карте, найдите в поле «Найти узел» или выберите в списке</span>
            <button class="more" onclick={dropOverlay}>Отмена</button>
          {:else if currentPath}
            <b class="qtext" title="{label(pathView.from)} → {label(pathView.to)}">Путь по карте: {label(pathView.from)} → {label(pathView.to)}</b>
            <span>{currentPath.steps.length} {stepWord(currentPath.steps.length)}</span>
            <span class="depth">вариант {Math.min(pathView.index, paths.length - 1) + 1} из {paths.length}
              <button aria-label="Предыдущий вариант пути" title="Предыдущий вариант ([)" disabled={paths.length < 2} onclick={() => shiftVariant(-1)}>◀</button>
              <button aria-label="Следующий вариант пути" title="Следующий вариант (])" disabled={paths.length < 2} onclick={() => shiftVariant(1)}>▶</button>
            </span>
            <label class="chk"><input type="checkbox" checked={pathView.directed} onchange={(e) => { pathView!.directed = e.currentTarget.checked; pathView!.index = 0; }} /> по направлению ссылок</label>
            <button class="more ghost" data-semantic="meaning-path" title="Путь по утверждениям смыслового слоя с основанием каждого шага" onclick={() => startMeaning()}>Смысловой путь</button>
            {@render closeOverlay()}
          {:else}
            <b class="qtext">Путь: {label(pathView.from)} → {label(pathView.to)}</b>
            <span>В режиме «{uiLabel("graphMode", mode).text}»{pathView.directed ? " по направлению ссылок" : ""} пути не длиннее {PATH_MAX_HOPS} шагов нет</span>
            {#if mode !== "all"}<button class="more ghost" onclick={() => setMode("all")}>Искать во всех связях</button>{/if}
            {#if pathView.directed}<button class="more ghost" onclick={() => { pathView!.directed = false; }}>Не учитывать направление</button>{/if}
            <button class="more ghost" data-semantic="meaning-path" title="Путь по утверждениям смыслового слоя с основанием каждого шага" onclick={() => startMeaning()}>Смысловой путь</button>
            {@render closeOverlay()}
          {/if}
        </div>
        {#if currentPath}
          <div class="banner" role="status"><span>Путь по карте показывает соседство на карте, а не зависимость.</span></div>
        {/if}
      {/if}
      {#if marks.size}
        <div class="qbar" role="region" aria-label="Подграф">
          <b>Подграф: {counted(marks.size, NODE)} · {documents(subgraphDocs.length)}</b>
          <button class="more ghost" disabled={!subgraphDocs.length} title={subgraphDocs.length ? "Заменить область поиска документами подграфа" : "В подграфе нет документов"} onclick={searchInSubgraph}>Искать в подграфе</button>
          <button class="more ghost" disabled={!subgraphFiles.length} title={subgraphFiles.length ? "Собрать контекст задачи по документам подграфа: подграф передаётся областью документов" : "В подграфе нет документов"} onclick={() => openContext(true)}>Собрать контекст</button>
          <button class="more" onclick={clearMarks}>Очистить</button>
        </div>
      {/if}
      {#if inboundView}
        <div class="qbar" role="region" aria-label="Кто ссылается">
          <b class="qtext" title={label(inboundView.center)}>Кто ссылается на «{label(inboundView.center)}»</b>
          <span>{inboundView.state === "loading" ? "читаем индекс ссылок…" : inboundView.state === "error" ? "не удалось прочитать" : documents(inboundView.sources.length)}</span>
          {@render closeOverlay()}
        </div>
      {/if}
      {#if sem}
        {@const wait = sem.state === "loading" ? "читаем смысловой слой…" : sem.state === "error" ? "не удалось выполнить" : ""}
        {#if sem.kind === "impact" && sem.center !== null}
          <div class="qbar" role="region" aria-label="Влияние изменения">
            <b class="qtext" title={label(sem.center)}>Что затронет правка «{label(sem.center)}»</b>
            <span>{#if sem.impact}прямое {sem.impact.direct.length} · косвенное {sem.impact.indirect.length} · ссылки-соседи {impactNeighbours.length}{:else}{wait}{/if}</span>
            {@render closeOverlay()}
          </div>
          {#if sem.impact}<div class="banner" role="status"><span>Результат означает «проверить описание», а не «сломано». Ссылки-соседи — не доказанная зависимость.</span></div>{/if}
        {:else if sem.kind === "meaning-path" && sem.center !== null && sem.to !== null}
          {@const mp = sem.meaning}
          <div class="qbar" role="region" aria-label="Смысловой путь">
            <b class="qtext" title="{label(sem.center)} → {label(sem.to)}">Смысловой путь: {label(sem.center)} → {label(sem.to)}</b>
            {#if mp && mp.paths.length}
              <span>{counted(mp.paths.length, ["вариант", "варианта", "вариантов"])}</span>
              <span class="depth">вариант {Math.min(sem.index, mp.paths.length - 1) + 1} из {mp.paths.length}
                <button aria-label="Предыдущий смысловой путь" title="Предыдущий вариант ([)" disabled={mp.paths.length < 2} onclick={() => shiftMeaning(-1)}>◀</button>
                <button aria-label="Следующий смысловой путь" title="Следующий вариант (])" disabled={mp.paths.length < 2} onclick={() => shiftMeaning(1)}>▶</button>
              </span>
            {:else if mp}<span>{mp.resolution === "ambiguous" ? "имя неоднозначно" : "смысловых путей не найдено"}</span>
            {:else}<span>{wait}</span>{/if}
            <label class="chk"><input type="checkbox" checked={sem.structural} onchange={(e) => startMeaning(e.currentTarget.checked)} /> со структурными шагами</label>
            <button class="more ghost" onclick={backToMapPath}>Путь по карте</button>
            {@render closeOverlay()}
          </div>
        {:else if sem.kind === "context"}
          <div class="qbar" role="region" aria-label="Контекст задачи">
            <b class="qtext" title={ctxQuery}>Контекст «{ctxQuery.trim() || "…"}»</b>
            {#if sem.context}
              <span>{PROFILES.find((p) => p.id === ctxProfile)?.label.toLowerCase()} · {sem.context.covered} из {sem.context.total} ролей · {(sem.context.usedBytes / 1024).toFixed(1)}{sem.context.maxBytes ? ` из ${(sem.context.maxBytes / 1024).toFixed(0)}` : ""} КБ</span>
            {:else}<span>{sem.state === "form" ? "заполните задачу в инспекторе" : wait}</span>{/if}
            {@render closeOverlay()}
          </div>
        {:else if sem.kind === "topics"}
          <div class="qbar" role="region" aria-label="Обзор тем">
            <b>Обзор тем</b>
            <span>{sem.topics ? `${counted(sem.topics.topics.length, ["тема", "темы", "тем"])} · ${documents(sem.topics.documents.size)}` : wait}</span>
            <span class="depth" role="radiogroup" aria-label="Группировка тем">
              <button role="radio" aria-checked={sem.grouping === "communities"} class:on={sem.grouping === "communities"} class="wide" onclick={() => openTopics("communities")}>Сообщества</button>
              <button role="radio" aria-checked={sem.grouping === "modules"} class:on={sem.grouping === "modules"} class="wide" onclick={() => openTopics("modules")}>Модули</button>
            </span>
            {@render closeOverlay()}
          </div>
        {:else if sem.kind === "audit"}
          <div class="qbar" role="region" aria-label="Аудит связей">
            <b>Аудит связей</b>
            <span>{sem.audit ? `${counted(sem.audit.sections.reduce((n, s) => n + s.findings.length, 0), ["находка", "находки", "находок"])} · ${documents(sem.audit.documents.size)}` : wait}</span>
            {@render closeOverlay()}
          </div>
        {/if}
      {/if}
      </div>
    {/if}
    {#if query}
      <div class="qstack">
      <div class="qbar" role="region" aria-label="Вид запроса">
        <span class="qsq" aria-hidden="true"></span>
        <b class="qtext" title={query.text}>Запрос «{query.text}»</b>
        <span>{counted(queryResultCount, RESULT)}{#if queryRelatedCount} · {counted(queryRelatedCount, RELATED)}{/if}</span>
        <button class="more" disabled={queryLoading} onclick={() => void requestQuery(false, true)}>Проверить источники</button>
        <span>{uiLabel("searchMode", query.applied).text}{query.requested !== query.applied ? ` (запрошен «${uiLabel("searchMode", query.requested).text}»)` : ""} · {uiLabel("score", query.scoreKind).text}</span>
        <span class="depth" role="radiogroup" aria-label="Окружение результатов">Окружение
          {#each Array.from({ length: MAX_DEPTH + 1 }, (_, i) => i) as d (d)}<button role="radio" aria-checked={queryDepth === d} class:on={queryDepth === d} onclick={() => setDepth(d)}>{d}</button>{/each}
        </span>
        <button class="more" onclick={leaveQuery}>Общий вид</button>
      </div>
      {#if query.fallback || queryMissing || query.changedSnapshot || !query.results.length}
        <div class="banner" role="status">
          {#if query.fallback}<span title={query.fallback}><b>Режим поиска изменён:</b> {explanation("fallback", query.fallback).text}</span>{/if}
          {#if query.changedSnapshot}<span>Граф обновлён после поиска; выдача и её оценки сохранены.</span>{/if}
          {#if queryMissing}<span><b>Граф неполон:</b> {queryMissing} источников изменены, недоступны или вне карты — причины в инспекторе запроса.</span>{/if}
          {#if !query.results.length}<span><b>Ничего не найдено:</b> порог {query.minScore.toFixed(2)}.</span>{/if}
        </div>
      {/if}
      {#if queryShape?.truncated}
        <div class="banner" role="status">
          <span><b>Показано {queryShape.shown.nodes} из {counted(queryShape.known.nodes, OF_NODE)} · {queryShape.shown.edges} из {counted(queryShape.known.edges, OF_LINK)}.</b> Результаты не вытесняются окружением.</span>
          {#if queryAtMaximum}<span>Достигнут предел вида: уменьшите глубину или режим связей.</span>{:else}<button class="more" onclick={moreQuery}>Показать ещё</button>{/if}
        </div>
      {/if}
      </div>
    {/if}
    {#if status}
      <div class="banner state" class:quiet={!(controls.updateEnabled || status.error || status.file_errors_total)} role="status" aria-label="Состояние графа">
        <span title={`${status.completeness ?? "unknown"} · ${status.job_state ?? "idle"}`}>{graphDataLabel(status)} · {uiLabel("completeness", status.completeness ?? "unknown").text}{(status.job_state ?? "idle") !== "idle" ? ` · ${uiLabel("graphJob", status.job_state ?? "idle").text}` : ""}</span>
        {#if controls.staleReason}<span>Ждёт обновления: {controls.staleReason}</span>{/if}
        <button class="more" disabled={!controls.updateEnabled} title={controls.updateReason} onclick={() => void startBuild()}>{controls.updateLabel}</button>
        <button class="more ghost" disabled={!controls.stopEnabled} title={controls.stopReason} onclick={() => void stopBuild()}>Остановить построение</button>
        {#if building && status.progress}<span>{({ structure: "Разбор документов", similarity: "Расчёт близости", similarity_pairs: "Сравнено пар", publish: "Публикация" } as Record<string, string>)[status.progress.phase] ?? "Построение"}: {status.progress.processed}{status.progress.total === null ? "" : ` / ${status.progress.total}`} · {(status.progress.elapsed_ms / 1000).toFixed(1)} с</span>{/if}
        {#if status.file_errors_total}<details><summary>Файлов с ошибками: {status.file_errors_total}</summary>{#each status.file_errors ?? [] as error}<div>{error.path}: {error.message}</div>{/each}</details>{/if}
        {#if status.error}<span>{status.error}</span>{/if}
      </div>
    {/if}
    {#if layerIssues.length}
      <div class="banner" role="status">
        {#each layerIssues as kind (kind)}<span><b>{uiLabel("edgeKind", kind).text}:</b> <span title={slice.layers[kind].note}>{graphNote(slice.layers[kind].note).text}</span>.</span>{/each}
      </div>
    {/if}
    {#if loaded && !loadError && slice.truncated}
      <div class="banner" role="status">
        <span title={slice.limitReasons.join("; ")}><b>Граф усечён:</b> {limitText(slice.limitReasons)}. Связи между показанными узлами полны; остальное не потеряно.</span>
        {#if atMaximum}<span>Достигнут максимум среза: сузьте область в дереве.</span>{:else}<button class="more" onclick={() => void continueSlice()} disabled={loading}>Показать ещё</button>{/if}
      </div>
    {/if}
    </div>
  {/if}

  <div class="stage" bind:this={stage}>
    {#if view === "map"}
      {#if rendererError}
        <p class="empty" role="alert">{rendererError}</p>
      {:else if !loaded}
        <p class="empty" role="status">Загрузка графа…</p>
      {:else if loadError}
        <div class="empty" role="alert">
          <b>{graphNotReady ? (building ? "Граф строится" : "Граф ещё не построен или устарел") : "Граф недоступен"}</b>
          <span>{loadError}</span>
          {#if graphNotReady && !building}<button class="act" disabled={!controls.updateEnabled} title={controls.updateReason} onclick={() => void startBuild()}>{controls.updateLabel}</button>{/if}
        </div>
      {:else if slice.docCount === 0}
        <div class="empty" role="status"><b>В выбранной области нет документов</b><span>Измените область в дереве или в фильтре документов.</span></div>
      {/if}
      <canvas
        bind:this={canvas}
        use:fileMenu
        class:hide={slice.docCount === 0 || !!loadError || !loaded}
        tabindex="0"
        aria-label="Карта графа. Стрелки — выбор соседнего узла, M — режим связей, Enter — раскрыть разделы, пробел — закрепить, F — вписать, Shift+F10 — меню файла, Escape — снять выбор"
        onpointerdown={onDown}
        onpointermove={onMove}
        onpointerup={onUp}
        onpointercancel={onUp}
        onpointerleave={onLeave}
        ondblclick={onDouble}
        onwheel={onWheel}
        onkeydown={onKey}
      ></canvas>
      <!-- Цель меню файла; фокус после закрытия меню возвращается на холст. -->
      <span class="menu-anchor" bind:this={menuAnchor} tabindex="-1" aria-hidden="true" onfocus={() => canvas?.focus({ preventScroll: true })}></span>
      {#if tip}<div class="tip" style:left="{Math.min(tip.x + 12, size.w - 190)}px" style:top="{Math.max(2, tip.y + 14)}px" role="tooltip">{tip.text}</div>{/if}
      {#if loaded && !loadError && slice.docCount > 0 && slice.edges.length === 0}<p class="note" role="status">У документов области нет допущенных связей: порог близости не пройден, ссылок нет.</p>{/if}
      <div class="status" role="status">
        <span class="dot {motion}" title={uiLabel("motion", motion).text}></span>
        {#if query}
          {#if !mini}{uiLabel("motion", motion).text} · {/if}<b>Запрос: {counted(queryResultCount, RESULT)}</b><span class:lt={mini}>{#if queryRelatedCount} · {counted(queryRelatedCount, RELATED)}{/if} · {counted(queryShape?.shown.nodes ?? 0, NODE)}{#if !mini} · {counted(queryShape?.shown.edges ?? 0, LINK)}{/if} · {uiLabel("graphMode", mode).text.toLowerCase()}</span>
        {:else if mini && isLocal() && focusIndex !== null}
          <b>Локальный граф</b> · <span class="lt" title={slice.nodes[focusIndex].label}>{slice.nodes[focusIndex].label}</span>{#if nodeCount <= 1} · нет связей в режиме «{uiLabel("graphMode", mode).text}»{:else} · {uiLabel("graphMode", mode).text.toLowerCase()}{/if}
        {:else if !mini && localView && localShape}
          {uiLabel("motion", motion).text} · <b>Локальный граф: {localShape.depthOf.size} из {ofDocuments(slice.docCount)}</b> · глубина {localView.depth}
        {:else if mini}
          <b>Документы {slice.docCount}</b> · {uiLabel("graphMode", mode).text.toLowerCase()}
        {:else}
          {uiLabel("motion", motion).text} · <b>Документы {slice.docCount} из {slice.totals.documents}</b>{#if shownChunks} · разделов {shownChunks} из {slice.totals.chunks}{/if}{#if isolates} · <button class="inline" onclick={() => (isolatesOnly = !isolatesOnly)} aria-pressed={isolatesOnly}>без связей: {isolates}</button>{/if}
        {/if}
      </div>
      {#if mini && query}
        <div class="qplate"><span class="qsq" aria-hidden="true"></span><span class="qt" title={query.text}>Запрос «{query.text}»</span><button class="inline" onclick={leaveQuery}>Общий вид</button></div>
      {/if}
      {#if queryOffered}
        <div class="qplate dashed"><span class="qt" title={queryInput()?.text}>Запрос «{queryInput()?.text}»</span><button class="inline" onclick={enterQuery}>{mini ? "Показать" : "Показать запрос в графе"}</button></div>
      {/if}
      {#if mini}
        <div class="mini-tools">
          <button aria-label="Вписать" title="Вписать" onclick={() => fit()}><Icon name="fit" size={13} width={1.8} /></button>
          <button aria-label={stopped ? "Запустить движение" : "Остановить движение"} title={stopped ? "Запустить движение" : "Остановить движение"} onclick={() => setStopped(!stopped)} disabled={reduced}><Icon name={stopped ? "play" : "pause"} size={13} width={1.8} /></button>
          <button class="mode-btn" aria-label="Режим связей: {uiLabel("graphMode", mode).text}. Переключить" title="Связи: {uiLabel("graphMode", mode).text} (клик — следующий режим)" onclick={cycleMode}>
            {#if mode === "links"}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8" /></svg>
            {:else if mode === "all"}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3 8l9 5 9-5-9-5zM3 13l9 5 9-5" /></svg>
            {:else}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9c3-3 5 3 8 0s5 3 8 0M4 16c3-3 5 3 8 0s5 3 8 0" /></svg>
            {/if}
          </button>
          <button data-pop-toggle aria-label="Настройки раскладки" aria-expanded={popover === "settings"} title="Настройки раскладки" onclick={() => (popover = popover === "settings" ? null : "settings")}><Icon name="gear" size={13} width={1.8} /></button>
          <button aria-label="Открыть полный граф" title="Открыть полный граф вкладкой" onclick={() => openFull()}><Icon name="arrow-right" size={13} width={1.8} /></button>
        </div>
        {#if popover === "settings"}
          <section class="pop" aria-label="Настройки раскладки">{@render forcesForm()}</section>
        {/if}
        {#if selectedNode}
          <div class="caption" role="status">
            <b title={selectedNode.label}>{selectedNode.label}</b>
            <span>{counted(connections.length, LINK)}</span>
            {#if selectedNode.kind !== "query"}
              <button class="inline" onclick={() => openSource(selectedNode.index)}>Открыть</button>
              <button class="inline" onclick={() => openFull(selectedNode.index)}>В графе</button>
            {/if}
          </div>
        {/if}
      {/if}
      {#if legendOpen && !mini}
        <section class="legend" aria-label="Легенда графа" use:focusOpenedLegend>
          <button class="close" aria-label="Закрыть легенду" title="Закрыть легенду" onclick={() => { host.focus({ preventScroll: true }); legendOpen = false; }}>×</button>
          <h4>Виды связей</h4>
          {#each EDGE_KINDS as kind (kind)}
            <div class="row"><svg width="34" height="12" viewBox="0 0 34 12" aria-hidden="true"><line x1="1" y1="6" x2="29" y2="6" stroke={palette?.kindCss[kind] ?? "currentColor"} stroke-width="2.2" stroke-dasharray={dash(kind)} />{#if kind === "markdown_link"}<path d="M33 6l-6-3.5v7z" fill={palette?.kindCss[kind] ?? "currentColor"} />{/if}</svg>{uiLabel("edgeKind", kind).text}<small>{kind === "markdown_link" ? "стрелка на конце «куда ссылаются»" : kind === "chunk_similarity" ? "штрих, без стрелки" : "сплошная, без стрелки"}</small></div>
          {/each}
          {#if query}
            <div class="row"><svg width="34" height="12" viewBox="0 0 34 12" aria-hidden="true"><line x1="1" y1="6" x2="29" y2="6" stroke={palette?.kindCss.query_result ?? "currentColor"} stroke-width="2.2" /></svg>{uiLabel("edgeKind", "query_result").text}<small>оценка поиска; без оценки — пунктир</small></div>
          {/if}
          <p class="hint">Взаимные ссылки — одна линия со стрелками на обоих концах. В покое линии серые и тонкие; цвет вида — у связей выбранного или наведённого узла. Размер узла — число связей, цвет — модуль.</p>
          <h4>Сила связи (s)</h4>
          <p class="hint">Толщина и яркость растут с силой; шкала абсолютная, от других рёбер экрана не зависит.</p>
          <div class="scale">
            {#each sampleS as s (s)}
              {@const e = { kind: "document_similarity" as EdgeKind, s, raw: s }}
              <div><svg width="40" height="8" viewBox="0 0 40 8" aria-hidden="true"><line x1="2" y1="4" x2="38" y2="4" stroke={palette?.kindCss.document_similarity} stroke-opacity={brightnessOf(drawStrength(e))} stroke-width={widthOf(drawStrength(e))} /></svg><span title="cosine">Близость {s.toFixed(2)}</span></div>
            {/each}
          </div>
          <p class="hint">Значения разных видов не сопоставимы как мера зависимости. Близость — не доказанная зависимость.</p>
          <h4>Узлы</h4>
          <div class="row"><svg width="34" height="12" viewBox="0 0 34 12" aria-hidden="true"><circle cx="8" cy="6" r="4.5" fill="var(--muted)" /><path d="M24 0.5l5.5 5.5-5.5 5.5-5.5-5.5z" fill="var(--faint)" /></svg>документ · раздел</div>
          <div class="row"><svg width="34" height="12" viewBox="0 0 34 12" aria-hidden="true"><circle cx="8" cy="6" r="4.5" fill="none" stroke="var(--accent)" stroke-width="2" /><rect x="22" y="1" width="4" height="4" fill="var(--accent)" /></svg>выбран · закреплён</div>
        </section>
      {/if}
    {:else}
      <div class="list">
        <div class="list-tools">
          <input type="search" placeholder="Фильтр списка" aria-label="Фильтр списка узлов" bind:value={listFilter} />
          <label class="chk"><input type="checkbox" bind:checked={isolatesOnly} /> без связей</label>
          <span class="count">{rows.length}</span>
        </div>
        {#if rendererError}<p class="note" role="alert">{rendererError}</p>{/if}
        <ul aria-label="Узлы графа">
          {#each rows.slice(0, 400) as n (n.index)}
            {@const file = fileNode(n.index)}
            <li>
              <button data-menu-kind={file ? "file" : undefined} data-document-path={file?.documentPath} data-tree-node={file?.path} data-tree-kind={file?.kind} class:on={selected?.type === "node" && selected.index === n.index} onclick={() => select({ type: "node", index: n.index })}>
                <span class="glyph {n.node.kind}"></span><span class="name" title={n.node.label}>{n.node.label}</span><small>{n.node.module}</small><b>{n.degree}</b>
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
      {#if toast}<div class="toast" role="status" aria-live="polite">{toast}</div>{/if}
    {#if popover === "settings" && !mini}
      <section class="pop full" aria-label="Настройки графа">{@render forcesForm()}</section>
    {/if}
    {#if popover === "analysis" && !mini}
      <div class="pop menu" role="menu" aria-label="Анализ" tabindex="-1" use:focusFirst onkeydown={menuKeys}>
        <button role="menuitem" data-analysis="context" onclick={() => { analysisButton?.focus(); openContext(marks.size > 0); }}>Контекст задачи<small>источники по ролям под задачу</small></button>
        <button role="menuitem" data-analysis="topics" onclick={() => { analysisButton?.focus(); openTopics(); }}>Обзор тем<small>темы проекта и их представители</small></button>
        <button role="menuitem" data-analysis="audit" onclick={() => { analysisButton?.focus(); openAudit(); }}>Аудит связей<small>изоляты, неразрешённые ссылки, кандидаты</small></button>
      </div>
    {/if}
    <!-- Поверх карты и списка: служебные строки запроса не двигают панель. -->
    {#if queryLoading}<p class="qnote wait" role="status">Строится граф запроса…</p>{/if}
    {#if queryError}<p class="qnote" role="alert">{queryError}</p>{/if}
  </div>

  {#if !mini}
    <aside class="inspector" aria-label="Инспектор графа">
      {#if notice}<p class="notice" role="status">{notice}</p>{/if}
      {#if sem}
        {#if sem.kind === "impact" && sem.center !== null}
          <section class="viewbox" aria-label="Влияние изменения">
            <h4>Что затронет правка «{label(sem.center)}»</h4>
            {@render semStatus()}
            {#if sem.impact}
              {@const im = sem.impact}
              {#if !im.direct.length && !im.indirect.length}
                <p class="hint" role="status">Документированных зависимостей не найдено{im.notes.semanticIncomplete ? "; смысловой слой неполон — это не доказывает, что правка ничего не затронет" : " в обработанных отношениях"}.</p>
              {/if}
              {#if im.entities}<p class="hint">Проверено сущностей документа в смысловом слое: {im.entities}.</p>{/if}
              {@render impactGroup("Прямое", im.direct)}
              {@render impactGroup("Косвенное", im.indirect)}
              <h4>Ссылки-соседи · {impactNeighbours.length}</h4>
              {#if impactNeighbours.length}
                <p class="hint">Ссылаются друг на друга. Это явные ссылки в тексте, а не доказанная зависимость.</p>
                <ul class="conns">
                  {#each impactNeighbours as i (i)}
                    <li><button onclick={() => select({ type: "node", index: i })} title={slice.nodes[i].path}><span class="name">{label(i)}</span><small>{slice.nodes[i].path}</small></button></li>
                  {/each}
                </ul>
              {:else}
                <p class="hint">У документа нет явных ссылок на карте.</p>
              {/if}
              {@render semNotes(im.notes.lines, im.notes.hint)}
            {/if}
          </section>
        {:else if sem.kind === "meaning-path" && sem.center !== null && sem.to !== null}
          <section class="viewbox" aria-label="Шаги смыслового пути">
            <h4>Смысловой путь «{label(sem.center)}» → «{label(sem.to)}»</h4>
            {@render semStatus()}
            {#if sem.meaning}
              {@const mp = sem.meaning}
              {#if mp.resolution === "ambiguous" || mp.resolution === "not_found"}
                <p class="hint" role="status">{mp.resolution === "ambiguous" ? "Имя конца пути неоднозначно: путь не угадывается." : "Конец пути не найден в смысловом слое."}</p>
                <ul class="conns">{#each mp.candidates as c, i (i)}<li><span class="name" title={c}>{c}</span></li>{/each}</ul>
              {:else if !mp.paths.length}
                <p class="hint" role="status">Смысловых путей {sem.structural ? "со структурными шагами " : ""}в области не найдено{mp.notes.semanticIncomplete ? "; смысловой слой неполон — отсутствие пути не доказывает отсутствие связи" : ""}.{sem.structural ? "" : " Структурные шаги (ссылки) можно включить галочкой в полосе."}</p>
              {:else}
                {@const path = mp.paths[Math.min(sem.index, mp.paths.length - 1)]}
                <ol class="conns steps">
                  {#each path.steps as step, i (i)}
                    <li>
                      <span class="name" title={step.sentence}>{i + 1}. {step.sentence}</span>
                      <small>{step.forward ? "ход по направлению утверждения" : "ход против направления утверждения"}{step.negative ? " · в источнике отрицание" : ""}</small>
                      {#each step.conditions as c, k (k)}<small>условие: {c}</small>{/each}
                      {@render proofList(step.proofs)}
                    </li>
                  {/each}
                </ol>
                {#if !path.complete}<p class="hint">Путь неполный: обход остановлен пределом.</p>{/if}
                <p class="hint">Кратчайший путь не объясняет причину: проверьте основания шагов.</p>
              {/if}
              {@render semNotes(mp.notes.lines, mp.notes.hint)}
            {/if}
          </section>
        {:else if sem.kind === "context"}
          <section class="viewbox" aria-label="Контекст задачи">
            <h4>Контекст задачи</h4>
            <div class="form">
              <label>Задача<textarea rows="3" bind:value={ctxQuery} aria-label="Задача для контекста" placeholder="Что нужно сделать или выяснить?"></textarea></label>
              <label>Профиль<select bind:value={ctxProfile} aria-label="Профиль задачи">{#each PROFILES as p (p.id)}<option value={p.id}>{p.label}</option>{/each}</select></label>
              <label>Бюджет<select bind:value={ctxBudget} aria-label="Бюджет контекста">{#each CONTEXT_BUDGETS as b (b)}<option value={b}>{b} токенов</option>{/each}</select></label>
              <label class="chk"><input type="checkbox" bind:checked={ctxSubgraph} disabled={!subgraphFiles.length} /> Только документы подграфа ({subgraphFiles.length})</label>
              <button class="act" onclick={runContext} disabled={!ctxQuery.trim() || sem.state === "loading"}>Собрать контекст</button>
            </div>
            {#if ctxSubgraph && subgraphFiles.length}<p class="hint">Подграф передан областью документов: отдельного входа по узлам в контракте v1 нет.</p>{/if}
            {#if sem.state !== "form"}{@render semStatus()}{/if}
            {#if sem.context}
              {@const cx = sem.context}
              {#each cx.groups as g (g.role)}
                <h4 title={uiLabel("role", g.role).hint}>{g.label} · {g.proofs.length}</h4>
                {@render proofList(g.proofs)}
              {/each}
              {#if !cx.groups.length}<p class="hint" role="status">Источников по ролям не найдено для этой задачи в выбранной области.</p>{/if}
              {#if cx.missing.length}<p class="hint" role="status" title={cx.missing.join(", ")}>Непокрытые роли: {cx.missing.map((r) => uiLabel("role", r).text).join(", ")}. Это значит «не найдено в обработанных отношениях», а не «их нет».</p>{/if}
              <p class="hint">Бюджет {cx.budgetMode === "estimated" ? "оценочный (по размеру ответа, не токены вашей модели)" : "точный"}: использовано {(cx.usedBytes / 1024).toFixed(1)} КБ{cx.maxBytes ? ` из ${(cx.maxBytes / 1024).toFixed(0)}` : ""}.</p>
              {@render semNotes(cx.notes.lines, cx.notes.hint)}
            {/if}
          </section>
        {:else if sem.kind === "topics"}
          <section class="viewbox" aria-label="Темы проекта">
            <h4>Темы проекта{sem.topics ? ` · ${sem.topics.topics.length}` : ""}</h4>
            {@render semStatus()}
            {#if sem.topics}
              {@const tv = sem.topics}
              <p class="hint">Группировка: {tv.grouping === "modules" ? "по модулям" : "сообщества по связям документов"}. Названия собраны из заголовков представителей, а не придуманы. Темы показаны номерами на документах карты.</p>
              {#if !tv.topics.length}<p class="hint" role="status">Тем не найдено: в области нет сгруппированных документов.</p>{/if}
              <ul class="conns topics">
                {#each tv.topics as t (t.id)}
                  <li class:on={sem.topic === t.number}>
                    <span class="name" title={t.label}><b>{t.number}.</b> {t.label}</span>
                    <small>{documents(t.members.length)}</small>
                    <span class="row-actions">
                      <button class="inline" aria-pressed={sem.topic === t.number} onclick={() => pickTopic(t.number)}>{sem.topic === t.number ? "Показать все темы" : "Показать на карте"}</button>
                      <button class="inline" onclick={() => markTopic(t)}>В подграф</button>
                    </span>
                    {#if t.representatives.length}<span class="row-actions">Представители: {#each t.representatives as r (r.id)}<button class="inline" onclick={() => selectDocument(r.id)}>{r.title}</button>{/each}</span>{/if}
                  </li>
                {/each}
              </ul>
              {@render semNotes(tv.notes.lines, tv.notes.hint)}
            {/if}
          </section>
        {:else if sem.kind === "audit"}
          <section class="viewbox" aria-label="Аудит связей">
            <h4>Аудит связей</h4>
            {@render semStatus()}
            {#if sem.audit}
              {@const au = sem.audit}
              {@const current = au.sections.find((s) => s.id === sem!.section) ?? au.sections[0]}
              <div class="tabs" role="group" aria-label="Разделы аудита">
                {#each au.sections as s (s.id)}<button class="act" aria-pressed={current.id === s.id} onclick={() => pickAuditSection(s.id)}>{s.title} · {s.error ? "!" : s.findings.length}</button>{/each}
              </div>
              <p class="hint">{current.caution}</p>
              {#if current.error}
                <p class="hint" role="alert">{current.error}</p>
                <div class="actions"><button class="act" onclick={openAudit}>Повторить аудит</button></div>
              {:else if !current.findings.length}
                <p class="hint" role="status">Не найдено{current.truncated ? ", но обход усечён" : ""}. Это не доказательство, что проблем нет.</p>
              {:else}
                <ul class="conns rich">
                  {#each current.findings.slice(0, 40) as f, i (i)}
                    <li>
                      <span class="name" title={f.label}>{f.label || "Без названия"}</span>
                      <small>{f.detail}</small>
                      {@render proofList(f.proofs)}
                      {#if f.documents.length}<button class="inline" onclick={() => selectDocument(f.documents[0])}>На карте</button>{/if}
                    </li>
                  {/each}
                </ul>
                {#if current.findings.length > 40}<p class="trunc">Показаны 40 из {current.findings.length}.</p>{/if}
              {/if}
              {@render semNotes(au.notes, au.hint)}
            {/if}
          </section>
        {/if}
      {/if}
      {#if pathView && currentPath && sem?.kind !== "meaning-path"}
        <section class="viewbox" aria-label="Шаги пути">
          <h4>Шаги пути · {currentPath.steps.length}</h4>
          <ol class="conns steps">
            {#each currentPath.steps as step, i (i)}
              <li>
                <span class="name" title="{label(currentPath.nodes[i])} — {label(currentPath.nodes[i + 1])}">{i + 1}. {label(currentPath.nodes[i])} {step.edge.kind === "markdown_link" ? (step.forward ? "→" : "←") : "—"} {label(currentPath.nodes[i + 1])}</span>
                <small>{uiLabel("edgeKind", step.edge.kind).text} · {step.edge.kind === "markdown_link" ? linesText(step.edge) : `Оценка по близости ${step.edge.raw === null ? "—" : step.edge.raw.toFixed(2)}`}</small>
                {#if step.edge.kind === "markdown_link" && step.edge.lines.length}<button class="inline" onclick={() => openSource(step.edge.a, step.edge.lines[0])}>Открыть основание</button>{/if}
              </li>
            {/each}
          </ol>
          <p class="hint">Показано соседство на карте в режиме «{uiLabel("graphMode", mode).text}», а не зависимость. Путь по утверждениям с основаниями — кнопка «Смысловой путь» в полосе.</p>
        </section>
      {/if}
      {#if inboundView}
        <section class="viewbox" aria-label="Кто ссылается">
          <h4>Кто ссылается на «{label(inboundView.center)}»</h4>
          {#if inboundView.state === "loading"}
            <p class="hint" role="status">Читаем индекс ссылок…</p>
          {:else if inboundView.state === "error"}
            <p class="hint" role="alert">Не удалось прочитать ссылки: {inboundView.error}. Это не значит, что ссылок нет.</p>
            <div class="actions"><button class="act" onclick={() => void startInbound(inboundView!.center)}>Повторить</button></div>
          {:else if !inboundView.known}
            <p class="hint" role="status">Документа ещё нет в индексе ссылок: он появится после сохранения на диск.</p>
          {:else if !inboundView.sources.length}
            <p class="hint" role="status">Ни один документ не ссылается на «{label(inboundView.center)}» по индексу ссылок на диске.</p>
          {:else}
            <p class="hint">{plural(inboundView.sources.length, ["Ссылается", "Ссылаются", "Ссылаются"])} {documents(inboundView.sources.length)}. Это явные ссылки в тексте, а не доказанные зависимости; открытие источника область поиска не меняет.</p>
            <ul class="conns">
              {#each inboundView.sources as source (source.path)}
                {@const onMap = onMapIndex(source.path)}
                <li>
                  <button onclick={() => openInbound(source)} title="Открыть «{source.path}» на строке ссылки">
                    <span class="name">{linkTitle(source.title, source.path)}</span>
                    <small>{source.path} · {source.lines.length ? `строки ${source.lines.slice(0, 6).join(", ")}${source.lines.length > 6 ? "…" : ""}` : "строки неизвестны"}{onMap === null ? " · вне карты" : ""}</small>
                  </button>
                  {#if onMap !== null}<button class="inline" onclick={() => { selected = { type: "node", index: onMap }; schedule(); }}>На карте</button>{/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}
      {#if selectedNode}
        <header>
          <span class="kind">{uiLabel("nodeKind", selectedNode.kind).text}</span>
          <h3>{selectedNode.label}</h3>
          {#if selectedNode.kind !== "query"}<p class="path">{selectedNode.path} · модуль {selectedNode.module}{#if selectedNode.kind === "chunk"} · строки {selectedNode.firstLine}–{selectedNode.lastLine}{/if}</p>{/if}
          {#if selectedNode.kind === "chunk"}<p class="path">Владелец: <button class="inline" onclick={() => select({ type: "node", index: selectedNode.owner })}>{label(selectedNode.owner)}</button></p>{/if}
        </header>
        <div class="actions">
          {#if selectedNode.kind !== "query"}<button class="act" disabled={query?.results.some(r => r.node === selectedNode.index && (r.status === "deleted_since_search" || r.status === "unavailable"))} onclick={() => openSource(selectedNode.index)}><Icon name="doc" size={13} width={1.8} /> {selectedNode.kind === "document" ? "Открыть" : "Открыть диапазон"}</button>{/if}
          {#if selectedNode.kind === "document" && selectedNode.chunks && !query}
            <button class="act" onclick={() => void toggleExpand(selectedNode.index)} disabled={loading}>{expanded[selectedNode.index] ? "Свернуть разделы" : `Раскрыть разделы (${selectedNode.chunks})`}</button>
          {/if}
          <button class="act" onclick={() => pin(selectedNode.index)} aria-pressed={pinnedSel}>{pinnedSel ? "Открепить" : "Закрепить"}</button>
          {#if selectedNode.kind !== "query" && !selectedNode.ghost}
            <button class="act" aria-pressed={marks.has(selectedNode.index)} title="Отметить для «Искать в подграфе» (Shift+щелчок, Shift+пробел)" onclick={() => toggleMark(selectedNode.index)}>{marks.has(selectedNode.index) ? "Из подграфа" : "В подграф"}</button>
          {/if}
          {#if selectedNode.kind === "document"}
            {#each GRAPH_ACTIONS as action (action.id)}
              <button class="act" data-inspector-action={action.id} title={action.hint} onclick={() => runAction(action.id)}>{action.label}</button>
            {/each}
          {/if}
        </div>
        {#if selectedNode.kind === "document" && expanded[selectedNode.index] && expanded[selectedNode.index] < selectedNode.chunks}
          <p class="trunc" role="status">Показано {expanded[selectedNode.index]} из {counted(selectedNode.chunks, OF_SECTION)}. <button class="inline" onclick={() => void moreChunks(selectedNode.index)} disabled={loading}>Ещё {Math.min(PORTION, selectedNode.chunks - expanded[selectedNode.index])}</button></p>
        {/if}
        {#if selectedNode.kind === "query" && query}
          <p class="origin">Запрос поиска. Режим «{uiLabel("searchMode", query.applied).text}», {uiLabel("score", query.scoreKind).text}. Граф по тексту запроса ничего не ищет: на карте документы выдачи и их окружение по ссылкам и по смыслу.</p>
          <h4>Результаты · {query.results.length}</h4>
          <ul class="conns">
            {#each query.results as r (r.rank)}
              <li>
                <button disabled={r.node === null} title={r.reason ?? r.path} onclick={() => r.node !== null && select({ type: "node", index: r.node })}>
                  <span class="name">{r.rank}. {r.title}</span><small>{r.score === null ? "—" : r.score.toFixed(2)}{r.channel === "related" ? " · связанный источник" : ""} · {SOURCE_TEXT[r.status]}{r.node === null ? ` · ${r.reason}` : ""}</small>
                </button>
              </li>
            {/each}
          </ul>
        {:else if selectedNode.qrole && query}
          {@const found = query.results.find((x) => x.node === selectedNode.index)}
          {#if found}
            <p class="origin">{SOURCE_TEXT[found.status]} · {found.channel === "related" ? "Связанный источник без оценки запроса" : `Результат поиска №${found.rank}`}{found.score !== null ? ` · ${uiLabel("score", found.kind).text} ${found.score.toFixed(2)}` : ""}. Совпавших фрагментов: {found.fragments.length}.</p>
            <ul class="conns">
              {#each found.fragments as f, i (i)}<li class="frag"><span class="name" title={f.heading}>{f.heading || "без заголовка"}</span><small>строки {f.first}–{f.last} · {f.score === null ? "оценки нет" : f.score.toFixed(2)}</small></li>{/each}
            </ul>
          {/if}
        {/if}
        <h4>Связи · {connections.length}</h4>
        {#each CONN_KINDS as kind (kind)}
          {@const items = connections.filter((c) => c.edge.kind === kind)}
          {#if items.length}
            <h5>{uiLabel("edgeKind", kind).text} · {items.length}</h5>
            <ul class="conns">
              {#each items.slice(0, 40) as c (c.edge.id)}
                {@const line = edgeLine(c.edge)}
                <li>
                  <button onclick={() => select({ type: "edge", id: c.edge.id })} title="Показать основание связи">
                    <svg width="30" height="10" viewBox="0 0 30 10" aria-hidden="true"><line x1="1" y1="5" x2="27" y2="5" stroke={palette?.kindCss[kind]} stroke-opacity={line.b} stroke-width={line.w} stroke-dasharray={dash(kind)} />{#if kind === "markdown_link"}<path d="M29 5l-4-2.4v4.8z" fill={palette?.kindCss[kind]} />{/if}</svg>
                    <span class="name">{kind === "markdown_link" ? (c.edge.a === selectedNode.index ? "→ " : "← ") : ""}{label(c.other)}</span>
                    <small>{c.edge.raw === null ? (c.edge.kind === "query_result" ? "без оценки" : "ссылка") : c.edge.raw.toFixed(2)}</small>
                  </button>
                </li>
              {/each}
            </ul>
            {#if items.length > 40}<p class="trunc">Показаны 40 из {items.length}; остальные — в списке карты.</p>{/if}
          {/if}
        {/each}
        {#if !connections.length}<p class="hint">У узла нет связей в выбранных видах и области. Он остаётся в списке.</p>{/if}
      {:else if selectedEdge}
        <header>
          <span class="kind">{uiLabel("edgeKind", selectedEdge.kind).text}</span>
          <h3>{edgeTitle(selectedEdge)}</h3>
        </header>
        <p class="origin">{originText(selectedEdge)}</p>
        <p class="hint">{selectedEdge.kind === "markdown_link" ? "Все ссылки имеют одну силу: частота не показывает важность." : selectedEdge.kind === "query_result" ? "Оценка поиска — не вероятность правильного ответа; оценка модели и оценка по близости не сопоставимы." : "Близость не доказывает зависимость и не заменяет ссылку."} Значения разных видов не сопоставимы.</p>
        <div class="actions">
          <button class="act" onclick={() => select({ type: "node", index: selectedEdge.a })}>Узел: {label(selectedEdge.a).slice(0, 22)}</button>
          <button class="act" onclick={() => select({ type: "node", index: selectedEdge.b })}>Узел: {label(selectedEdge.b).slice(0, 22)}</button>
          {#if selectedEdge.kind === "markdown_link" && selectedEdge.lines.length}<button class="act" onclick={() => openSource(selectedEdge.a, selectedEdge.lines[0])}><Icon name="doc" size={13} width={1.8} /> Источник ссылки</button>{/if}
        </div>
        <details class="facts">
          <summary>Подробнее</summary>
          <table aria-label="Числа связи">
            <tbody>
              <tr><th>{selectedEdge.kind === "query_result" ? "Оценка поиска" : "Исходная близость"}</th><td>{selectedEdge.raw === null ? (selectedEdge.kind === "query_result" ? "нет" : "нет (ссылка)") : selectedEdge.raw.toFixed(3)}</td></tr>
              {#if selectedEdge.kind === "markdown_link"}<tr><th>Строки в тексте</th><td>{linesText(selectedEdge)}</td></tr>{/if}
              <tr><th>Сила s</th><td>{selectedEdge.s.toFixed(3)}{selectedEdge.kind === "markdown_link" ? " (факт наличия)" : ""}</td></tr>
              <tr><th>Толщина</th><td>{widthOf(drawStrength(selectedEdge)).toFixed(2)} px</td></tr>
              <tr><th>Яркость</th><td>{pct(brightnessOf(drawStrength(selectedEdge)))} цвета вида</td></tr>
              <tr><th>Притяжение q(s)</th><td>{springOf(selectedEdge.s).toFixed(3)}</td></tr>
              <tr><th>Пружина после ограничения</th><td>{springOfSelected === null ? "—" : springOfSelected.toFixed(3)}</td></tr>
            </tbody>
          </table>
        </details>
      {:else}
        <header><span class="kind">Граф проекта</span><h3>Выберите документ</h3></header>
        <p class="hint">Щёлкните узел или найдите документ по названию — граф покажет, что с ним связано, и откроет источник. Движение камеры область поиска не меняет.</p>
        <details class="key-help">
          <summary>Как управлять картой с клавиатуры</summary>
          <dl>
            <dt>Стрелки</dt><dd>Выбрать соседний узел</dd>
            <dt>M</dt><dd>Следующий режим связей</dd>
            <dt>Enter</dt><dd>Раскрыть разделы документа; в «Путь до…» — выбрать второй документ</dd>
            <dt>O</dt><dd>Открыть источник выбранного</dd>
            <dt>Пробел</dt><dd>Закрепить или открепить</dd>
            <dt>F</dt><dd>Вписать карту</dd>
            <dt>Esc</dt><dd>Снять выбор</dd>
          </dl>
        </details>
      {/if}
      {#if query?.bundle}
        <GraphSearchBundle graph={query.bundle} states={Object.fromEntries(query.results.map(r => [r.path,r.status]))} related={query.applied === "mix"} embedded selected={packageIndex} onselect={(index) => { packageIndex = index; schedule(); }} />
      {/if}
    </aside>
  {/if}
</div>
</div>

<style>
  .menu-anchor { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .pgw { display: flex; flex: 1; min-width: 0; min-height: 0; height: 100%; container-type: inline-size; }
  .pgw:focus { outline: none; }
  .pg { position: relative; flex: 1; display: grid; grid-template-columns: minmax(0, 1fr) 300px; grid-template-rows: auto minmax(0, 1fr); flex: 1; min-height: 0; min-width: 0; height: 100%; background: var(--panel); font-size: var(--fs-sm); color: var(--text); overflow: hidden; }
  .pg.mini { display: flex; flex-direction: column; }
  .top { grid-column: 1 / -1; grid-row: 1; display: flex; flex-direction: column; min-width: 0; }
  .entry-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 10px; border-bottom: 1px solid var(--line); font-size: var(--fs-sm); }
  .entry-title { max-width: 32ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .entry-hint { flex: 1 1 260px; color: var(--muted); }
  .banner.state .ghost { background: transparent; }
  .banner.state.quiet { background: var(--panel-2); }
  .banner .more:disabled { opacity: 0.5; cursor: default; }
  .facts { margin-top: 6px; font-size: var(--fs-xs); }
  .facts summary { cursor: pointer; color: var(--muted); }
  .key-help { margin-top: 8px; font-size: var(--fs-xs); color: var(--muted); }
  .key-help summary { cursor: pointer; }
  .key-help dl { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; margin: 6px 0 0; }
  .key-help dt { font-weight: 600; color: var(--text); }
  .key-help dd { margin: 0; }
  .bar { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .banner { grid-column: 1 / -1; display: flex; gap: 8px 14px; align-items: center; flex-wrap: wrap; padding: 4px 10px; background: var(--mid-soft); color: var(--text); border-bottom: 1px solid var(--line); font-size: var(--fs-sm); }
  .qstack { grid-column: 1 / -1; display: flex; flex-direction: column; }
  .qstack .banner { grid-column: auto; }
  .qbar { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; padding: 4px 10px; background: var(--accent-soft); border-bottom: 1px solid var(--line); font-size: var(--fs-sm); }
  .qbar .qtext { max-width: 38ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .qbar .more { border: 1px solid var(--line-2); background: var(--panel); border-radius: var(--r-xs); padding: 1px 8px; font-size: var(--fs-sm); margin-left: auto; }
  .qbar .depth { display: inline-flex; align-items: center; gap: 4px; }
  .qbar .depth button { width: 20px; height: 20px; border: 1px solid var(--line-2); background: var(--panel); border-radius: var(--r-xs); font-size: var(--fs-xs); }
  .qbar .depth button.on { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .qsq { display: inline-block; width: 9px; height: 9px; background: #d9730d; flex: none; }
  .qplate { position: absolute; left: 6px; top: 4px; display: flex; align-items: center; gap: 6px; max-width: calc(100% - 90px); padding: 2px 8px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel); font-size: var(--fs-xs); }
  .qplate.dashed { border-style: dashed; }
  .qplate button { white-space: nowrap; }
  .qplate .qt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* В мини-графе плашка стоит под панелью кнопок: иначе панель закрывает её ссылку. */
  .pg.mini .qplate { top: 32px; max-width: calc(100% - 12px); }
  .qnote { position: absolute; right: 8px; bottom: 28px; max-width: min(360px, calc(100% - 16px)); max-height: 50%; overflow: auto; margin: 0; padding: 4px 8px; border: 1px solid var(--line-2); border-radius: var(--r-sm); background: var(--panel); box-shadow: var(--shadow); font-size: var(--fs-sm); user-select: text; z-index: 3; }
  .qnote.wait { pointer-events: none; }
  .banner .more { border: 1px solid var(--line-2); background: var(--panel); border-radius: var(--r-xs); padding: 1px 8px; font-size: var(--fs-sm); }
  .stage { grid-column: 1; grid-row: 2; position: relative; min-width: 0; min-height: 0; overflow: hidden; background: var(--panel); }
  .pg.mini .stage { flex: 1; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; cursor: grab; touch-action: none; outline: none; }
  canvas.hide { visibility: hidden; }
  canvas:focus-visible { box-shadow: inset 0 0 0 2px var(--accent); }
  .find { display: flex; align-items: center; gap: 4px; height: 24px; padding: 0 6px; border: 1px solid var(--line-2); border-radius: var(--r-sm); color: var(--muted); }
  .find input { border: 0; background: transparent; outline: 0; width: 120px; font-size: var(--fs-xs); }
  .found { font-size: var(--fs-xs); color: var(--accent-text); }
  .modes { display: flex; gap: 0; flex-wrap: wrap; flex-basis: 100%; }
  .mode { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border: 1px solid var(--line-2); background: var(--panel); color: var(--muted); font-size: var(--fs-xs); margin-left: -1px; }
  .mode:first-child { border-radius: var(--r-sm) 0 0 var(--r-sm); margin-left: 0; }
  .mode:last-child { border-radius: 0 var(--r-sm) var(--r-sm) 0; }
  .mode[aria-checked="true"] { background: var(--accent-soft); color: var(--accent-text); border-color: var(--accent); position: relative; z-index: 1; }
  .mode:disabled { opacity: 0.5; cursor: default; }
  .mode b { font-weight: 600; }
  .mode .state { font-size: var(--fs-xs); padding: 0 5px; border-radius: var(--r-md); background: var(--mid-soft); color: var(--mid-text); }
  .mode .state.failed { background: var(--bad-soft); color: var(--bad); }
  .toast { position: absolute; left: 6px; top: 6px; max-width: calc(100% - 150px); padding: 4px 10px; border-radius: var(--r-md); background: var(--text); color: var(--panel); font-size: var(--fs-sm); line-height: 1.35; box-shadow: var(--shadow); pointer-events: none; z-index: 6; transition: opacity var(--motion-base) var(--ease-out), transform var(--motion-base) var(--ease-out); }
  @starting-style {
    .toast { opacity: 0; transform: translateY(-4px); }
  }
  .mini-tools .mode-btn { color: var(--accent-text); }
  .sep { flex: 1; }
  .tools { display: flex; gap: 1px; padding: 2px; border: 1px solid var(--line); border-radius: var(--r-xs); background: var(--panel); }
  .tools button, .mini-tools button { display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: var(--r-xs); background: transparent; color: var(--muted); }
  .tools button:hover, .mini-tools button:hover { background: var(--accent-soft); color: var(--accent-text); }
  .tools button[aria-pressed="true"], .tools button[aria-expanded="true"] { background: var(--accent-soft); color: var(--accent-text); }
  .tools button:disabled, .mini-tools button:disabled { opacity: 0.4; cursor: default; }
  .tools button:disabled:hover { background: transparent; color: var(--muted); }
  .reset:disabled { opacity: 0.5; cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .status { position: absolute; left: 8px; bottom: 6px; display: flex; align-items: center; gap: 6px; font-size: var(--fs-xs); color: var(--muted); background: color-mix(in srgb, var(--panel) 85%, transparent); padding: 1px 6px; border-radius: var(--r-sm); max-width: calc(100% - 16px); }
  .status b { white-space: nowrap; }
  .status .lt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); flex: none; }
  .dot.running { background: var(--accent); animation: pulse 1.2s infinite; }
  .dot.stopped { background: var(--mid); }
  @keyframes pulse { 50% { opacity: 0.35; } }
  .inline { border: 0; background: none; padding: 0; color: var(--accent-text); font-size: inherit; text-decoration: underline; text-underline-offset: 2px; }
  .tip { position: absolute; max-width: 240px; padding: 3px 7px; border-radius: var(--r-sm); background: var(--text); color: var(--panel); font-size: var(--fs-xs); pointer-events: none; z-index: 3; box-shadow: var(--shadow); }
  .mini-tools { position: absolute; top: 4px; right: 4px; display: flex; gap: 1px; padding: 2px; border: 1px solid var(--line); border-radius: var(--r-xs); background: var(--panel); opacity: 0; transition: opacity var(--motion-base); }
  .pg:hover .mini-tools, .mini-tools:focus-within, .pg:has(.pop) .mini-tools { opacity: 1; }
  .mini-tools button[aria-expanded="true"] { background: var(--accent-soft); color: var(--accent-text); }
  .caption { position: absolute; left: 6px; right: 6px; bottom: 24px; display: flex; align-items: center; gap: 8px; padding: 3px 8px; border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--panel); box-shadow: var(--shadow); font-size: var(--fs-xs); }
  .caption b { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .caption span { color: var(--muted); white-space: nowrap; }
  .empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 20px; text-align: center; color: var(--muted); margin: 0; }
  .note { position: absolute; top: 8px; left: 8px; right: 8px; margin: 0; padding: 4px 8px; border-radius: var(--r-sm); background: var(--mid-soft); color: var(--text); font-size: var(--fs-sm); }
  .legend { position: absolute; top: 8px; right: 8px; width: 250px; max-height: calc(100% - 16px); overflow: auto; padding: 8px 10px; border: 1px solid var(--line-2); border-radius: var(--r-md); background: var(--panel); box-shadow: var(--shadow); z-index: 4; }
  .legend h4, .inspector h4 { margin: 8px 0 3px; font-size: var(--fs-xs); letter-spacing: 0.02em; color: var(--muted); font-weight: 600; }
  .pop { position: absolute; top: 30px; right: 4px; width: min(230px, calc(100% - 8px)); padding: 6px 8px; border: 1px solid var(--line-2); border-radius: var(--r-md); background: var(--panel); box-shadow: var(--shadow); z-index: 5; }
  /* Всплывающие панели полного графа не выше карты: в узкой панели они прокручиваются, а не обрезаются. */
  .pop.full { top: 8px; right: 8px; width: 260px; max-height: calc(100% - 16px); overflow: auto; }
  .pop.menu { top: 34px; width: 230px; max-height: calc(100% - 42px); overflow: auto; padding: 4px; display: flex; flex-direction: column; }
  .pop.menu button { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; padding: 5px 8px; border: 0; border-radius: var(--r-xs); background: transparent; color: var(--text); font-size: var(--fs-sm); text-align: left; }
  .pop.menu button:hover { background: var(--accent-soft); color: var(--accent-text); }
  .pop.menu small { font-size: var(--fs-xs); color: var(--muted); }
  .tools .analysis-menu { width: auto; padding: 0 8px; font-size: var(--fs-sm); color: var(--text); border: 1px solid var(--line-2); }
  .pop h4 { margin: 0 0 4px; font-size: var(--fs-xs); color: var(--muted); font-weight: 600; }
  .opt { display: flex; align-items: center; gap: 6px; margin: 3px 0; font-size: var(--fs-xs); }
  .opt span { flex: 1; min-width: 0; }
  .opt b { font-variant-numeric: tabular-nums; color: var(--muted); font-weight: 600; min-width: 30px; text-align: right; }
  .opt input[type="range"] { width: 62px; accent-color: var(--accent); flex: none; }
  .slider span { flex: none; width: 104px; }
  .thr-row span { flex: none; }
  .reset { margin-top: 4px; border: 1px solid var(--line-2); background: transparent; color: var(--muted); border-radius: var(--r-xs); padding: 1px 8px; font-size: var(--fs-xs); }
  .legend h4:first-of-type { margin-top: 0; }
  .legend .close { float: right; width: 20px; height: 20px; padding: 0; border: 0; border-radius: var(--r-xs); background: transparent; color: var(--muted); }
  .legend .close:hover { background: var(--accent-soft); color: var(--accent-text); }
  .legend .row { display: flex; align-items: center; gap: 8px; margin: 2px 0; }
  .legend small { margin-left: auto; color: var(--faint); font-size: var(--fs-xs); }
  .legend .scale { display: flex; gap: 8px; }
  .legend .scale div { display: grid; justify-items: center; font-size: var(--fs-xs); color: var(--muted); }
  .viewbox { margin: 0 0 8px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
  .viewbox .form { display: flex; flex-direction: column; gap: 6px; margin: 4px 0; }
  .viewbox .form label { display: flex; flex-direction: column; gap: 2px; font-size: var(--fs-xs); color: var(--muted); }
  .viewbox .form label.chk { flex-direction: row; align-items: center; }
  .viewbox .form textarea, .viewbox .form select { font: inherit; font-size: var(--fs-sm); padding: 3px 6px; border: 1px solid var(--line-2); border-radius: var(--r-xs); background: var(--panel); color: var(--text); resize: vertical; }
  .viewbox .proof { display: flex; flex-direction: column; gap: 1px; margin: 2px 0 2px 4px; padding-left: 6px; border-left: 2px solid var(--line-2); font-size: var(--fs-xs); }
  .viewbox .proof q { quotes: "«" "»"; color: var(--text); }
  .viewbox .tabs { display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0; }
  .viewbox .conns.rich li, .viewbox .conns.topics li { flex-direction: column; align-items: flex-start; }
  .viewbox .conns.topics li.on { background: var(--accent-soft); border-radius: var(--r-xs); }
  .viewbox .row-actions { display: flex; flex-wrap: wrap; gap: 2px 10px; font-size: var(--fs-xs); color: var(--muted); }
  .qbar .depth button.wide { width: auto; padding: 0 8px; }
  .viewbox .steps { padding-left: 0; }
  .viewbox li { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; padding: 2px 4px; font-size: var(--fs-sm); }
  .viewbox li small { color: var(--muted); font-size: var(--fs-xs); }
  /* Текст шага и находки — сам ответ: переносится, а не обрезается. */
  .viewbox .conns.steps li { flex-direction: column; flex-wrap: nowrap; align-items: flex-start; }
  .viewbox .conns.steps .name, .viewbox .conns.rich .name { flex: none; max-width: 100%; white-space: normal; overflow: visible; overflow-wrap: anywhere; }
  .qbar .chk { display: inline-flex; align-items: center; gap: 4px; }
  .hint { margin: 4px 0; color: var(--muted); font-size: var(--fs-xs); line-height: 1.4; }
  .inspector { grid-column: 2; grid-row: 2; min-height: 0; overflow: auto; padding: 8px 10px; border-left: 1px solid var(--line); background: var(--panel); }
  .inspector header { margin-bottom: 6px; }
  .inspector .kind { font-size: var(--fs-xs); text-transform: uppercase; letter-spacing: 0.04em; color: var(--accent-text); font-weight: 600; }
  .inspector h3 { margin: 1px 0 2px; font-size: var(--fs-base); line-height: 1.3; overflow-wrap: anywhere; }
  .inspector h5 { margin: 6px 0 2px; font-size: var(--fs-xs); color: var(--muted); font-weight: 600; }
  .path { margin: 0; color: var(--muted); font-size: var(--fs-xs); overflow-wrap: anywhere; }
  .actions { display: flex; gap: 4px; flex-wrap: wrap; margin: 6px 0; }
  .act { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; height: 24px; border: 1px solid var(--line-2); border-radius: var(--r-sm); background: transparent; color: var(--text); font-size: var(--fs-xs); }
  .act:hover, .act[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); border-color: transparent; }
  .conns { list-style: none; margin: 0; padding: 0; }
  .conns button, .list li button { display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 4px; border: 0; border-radius: var(--r-xs); background: transparent; text-align: left; font-size: var(--fs-sm); }
  .conns button:hover, .list li button:hover { background: var(--panel-2); }
  .conns .name, .list .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conns small, .list small { color: var(--muted); font-size: var(--fs-xs); }
  .conns li.frag { display: flex; flex-direction: column; gap: 1px; padding: 2px 4px; }
  .conns li.frag .name { flex: none; }
  .origin { margin: 4px 0; line-height: 1.45; }
  table { width: 100%; border-collapse: collapse; margin: 6px 0; font-size: var(--fs-sm); }
  th { text-align: left; font-weight: 500; color: var(--muted); padding: 2px 6px 2px 0; }
  td { text-align: right; font-variant-numeric: tabular-nums; }
  tr + tr { border-top: 1px solid var(--line); }
  .trunc { margin: 4px 0; padding: 3px 6px; border-radius: var(--r-xs); background: var(--mid-soft); font-size: var(--fs-xs); }
  .notice { position: sticky; top: 0; z-index: 1; margin: 0 0 8px; padding: 4px 6px; border-radius: var(--r-xs); background: linear-gradient(var(--accent-soft), var(--accent-soft)) var(--panel); color: var(--accent-text); font-size: var(--fs-xs); }
  .list { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; }
  .list-tools { display: flex; gap: 8px; align-items: center; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  .list-tools input[type="search"] { flex: 1; height: 24px; border: 1px solid var(--line-2); border-radius: var(--r-sm); padding: 0 6px; background: transparent; font-size: var(--fs-xs); }
  .chk { display: flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--muted); }
  .count { color: var(--muted); font-size: var(--fs-xs); }
  .list .note { position: static; margin: 6px 8px; }
  .list ul { list-style: none; margin: 0; padding: 4px 6px; overflow: auto; flex: 1; }
  .list li button.on { background: var(--accent-soft); color: var(--accent-text); }
  .glyph { width: 8px; height: 8px; flex: none; background: var(--muted); border-radius: 50%; }
  .glyph.chunk { border-radius: 1px; transform: rotate(45deg) scale(0.8); background: var(--faint); }
  @container (max-width: 640px) {
    .pg:not(.mini) { grid-template-columns: minmax(0, 1fr); grid-template-rows: fit-content(40%) minmax(180px, 1fr) minmax(0, 30%); }
    .top { min-height: 0; overflow-y: auto; }
    .stage { grid-column: 1; }
    .inspector { grid-column: 1; grid-row: 3; border-left: 0; border-top: 1px solid var(--line); }
    .find input { width: 90px; }
  }
</style>
