<script lang="ts">
  import { tick, untrack } from "svelte";
  import { call, copyText } from "./api";
  import { splitView } from "./view-key";
  import { commandAdapter } from "./command-adapters";
  import { headingLinkText } from "./link-commands";
  import Icon from "./Icon.svelte";
  import Editor from "./Editor.svelte";
  import { editors, type EditorBuffer } from "./editors.svelte";
  import { catalog } from "./keybindings";
  import { keybindings } from "./keybindings.svelte";
  import { app, type DocumentReference, type ViewedDocument } from "./app.svelte";
  import { BarsError, type ReadOutput, type SearchOutput } from "./types";
  import { documentHeadings, renderDocument } from "./markdown";
  import { markTerms } from "./search-results";
  import { linkTitle, loadLinks, type DocumentLinks, type IncomingLink, type OutgoingLink } from "./document-links";
  import { linkTargets } from "./link-picker";
  import { followLink as documentLink } from "./follow-link.svelte";
  let { project, hit, initial }: { project: string; hit: DocumentReference; initial?: ViewedDocument } = $props();
  /** `project` — ключ вида: проект и, для документа worktree, имя worktree (worktrees.md, «Окно»). */
  const view = $derived(splitView(project));
  let doc = $state<ViewedDocument | null>(null), error = $state("");
  // Т-29: документ открывается в редакторе исходного Markdown; глаз переключает его на рендер.
  let source = $state(true);
  // Плавающая структура закрывает текст: выбор запоминается, без выбора в узкой панели она закрыта.
  const OUTLINE_KEY = "bars-editor-outline", OUTLINE_MIN_WIDTH = 700;
  let outlineChoice = $state<boolean | null>(null);
  let width = $state(0);
  try { const stored = localStorage.getItem(OUTLINE_KEY); if (stored !== null) outlineChoice = stored === "1"; } catch { /* хранилище недоступно */ }
  // Ширина 0 — панель ещё не измерена или скрыта.
  const outline = $derived(outlineChoice ?? (width === 0 || width >= OUTLINE_MIN_WIDTH));
  function showOutline(open: boolean) {
    outlineChoice = open;
    try { localStorage.setItem(OUTLINE_KEY, open ? "1" : "0"); } catch { /* хранилище недоступно */ }
  }
  let body = $state<HTMLDivElement>();
  let editor = $state<ReturnType<typeof Editor>>();
  let buffer = $state<EditorBuffer | null>(null);
  // Отрывок, к которому ведёт ссылка на документ. При переименовании и переносе в ней меняется только путь,
  // а буфер уже переехал: отрывок остаётся прежним объектом, и подсветка с прокруткой не срабатывают заново.
  let passage = $state.raw(untrack(() => hit));
  let passagePath = untrack(() => hit.path);
  /** Путь, на который последнее изменение ссылки перенесло документ; пусто — это было открытие. */
  let movedTo = "";
  $effect.pre(() => {
    const next = hit;
    untrack(() => {
      const renamed = next.path !== passagePath && buffer?.path === next.path;
      passagePath = next.path;
      movedTo = renamed ? next.path : "";
      if (!renamed) passage = next;
    });
  });
  const text = $derived(buffer?.text ?? doc?.text ?? "");
  let found = $state.raw<{ reference: DocumentReference; text: string } | null>(null);
  // Диапазон относится к версии текста при переходе; после правки не оживает при смене режима или отмене.
  $effect(() => { const reference = passage, current = doc; found = current ? { reference, text: untrack(() => text) } : null; });
  $effect(() => { if (found && text !== found.text) found = null; });
  const range = $derived(found && found.reference === passage && passage.first_line > 0 ? { first: passage.first_line, last: passage.last_line, column: passage.column, length: passage.length } : null);
  const html = $derived(doc && !source ? renderDocument(text, range ?? undefined) : "");
  const headings = $derived(documentHeadings(text));
  const status = $derived(buffer ? statusLabel(buffer) : "");
  // Панель разметки (Т-29): по умолчанию скрыта ради плотности окна; выбор запоминается.
  const TOOLBAR_KEY = "bars-editor-toolbar";
  let toolbar = $state(false), cheat = $state(false);
  try { toolbar = localStorage.getItem(TOOLBAR_KEY) === "1"; } catch { /* хранилище недоступно */ }
  function toggleToolbar() {
    toolbar = !toolbar;
    try { localStorage.setItem(TOOLBAR_KEY, toolbar ? "1" : "0"); } catch { /* хранилище недоступно */ }
  }
  const helpers: [string, string, string?][] = [
    ["editor.heading1", "H1"], ["editor.heading2", "H2"], ["editor.heading3", "H3"],
    ["editor.bold", "Ж", "bold"], ["editor.italic", "К", "italic"], ["editor.code", "‹›"], ["editor.codeBlock", "{ }"],
    ["editor.bulletList", "•"], ["editor.numberedList", "1."], ["editor.task", "☐"], ["editor.quote", "❝"],
    ["editor.table", "▦"], ["editor.link", "↗"],
  ];
  const helperTitle = (id: string) => {
    const hint = keybindings.hint(id);
    return `${catalog.find(c => c.id === id)?.title ?? id}${hint && hint !== "Не назначено" ? ` (${hint})` : ""}`;
  };
  /** «Закрыть вкладку» / «Отбросить правки» удалённого документа: буфер отбрасывается, вкладку закрывает окно. */
  function closeDeleted() {
    if (buffer) editors.discard(buffer);
    section?.dispatchEvent(new CustomEvent("bars:close-document", { bubbles: true }));
  }
  function helper(id: string) { editor?.run(id); editor?.focus(); }
  function statusLabel(b: EditorBuffer): string {
    switch (b.status) {
      case "dirty": return "Изменено";
      case "saving": return "Запись…";
      case "saved": return b.savedAt ? `Записано в ${new Date(b.savedAt).toLocaleTimeString("ru-RU")}` : "Записано";
      case "conflict": return "Конфликт версий";
      case "deleted": return "Файл удалён";
      case "error": return b.readFailed ? "Не прочитано" : "Не записано";
      case "readonly": return "Только чтение";
      default: return "";
    }
  }
  $effect(() => {
    const current = doc, path = hit.path, root = project;
    if (!current || current.missing) { buffer = null; return; }
    const seed = current.text;
    // Сверка с диском внутри attach читает состояние буфера: эффект от него зависеть не должен.
    const attached = untrack(() => editors.attach(root, path, seed));
    buffer = attached;
    // Отцепление — после нового attach: при повторном открытии и переименовании чистый буфер иначе удалился бы в промежутке вместе с отменой.
    return () => queueMicrotask(() => editors.detach(attached));
  });
  /** Название переименованного документа: `doc` при этом не заменяется, чтобы редактор не создавался заново. */
  let renamedTitle = $state<string | null>(null);
  $effect(() => {
    const reference = hit, path = project, seed = initial;
    let cancelled = false;
    error = "";
    const read = () => call<ReadOutput>("read", { cwd: view.project, project: view.project, ...(view.wt ? { wt: view.wt } : {}), path: `./${reference.path}` });
    if (seed && seed.hit.path === reference.path) { doc = seed; renamedTitle = null; }
    // Переименование или перенос (см. passage): с диска берётся только новое название.
    else if (movedTo === reference.path) void read().then(result => { if (!cancelled) renamedTitle = result.title; }).catch(() => {});
    else {
      doc = null;
      renamedTitle = null;
      void read().then(result => {
        if (!cancelled) doc = { hit: reference, title: result.title, text: result.text, missing: false };
      }).catch(e => {
        if (cancelled) return;
        if (e instanceof BarsError && e.kind === "file_not_found") doc = { hit: reference, title: reference.title, text: "", missing: true };
        else error = String(e);
      });
    }
    return () => { cancelled = true; };
  });
  let backlinks = $state<DocumentLinks | null>(null), backlinksError = $state(""), backlinksOpen = $state(false), backlinksHeight = $state(140);
  let section = $state<HTMLElement>();
  // Подпись вкладки задаётся при её создании: новое название после переименования или переноса окно получает отсюда.
  $effect(() => {
    const title = doc && !doc.missing ? renamedTitle ?? doc.title : null;
    if (title !== null) untrack(() => section?.dispatchEvent(new CustomEvent("bars:document-title", { bubbles: true, detail: title })));
  });
  // Только что созданный документ: фокус в редактор, когда он прочитан и принимает ввод; один раз на открытие.
  let focusedSeed: ViewedDocument | undefined;
  $effect(() => {
    const seed = initial;
    if (!seed?.hit.focusEditor || seed === focusedSeed || !doc || doc.missing || !editor || !buffer || buffer.status === "loading") return;
    focusedSeed = seed;
    focusEditor();
  });
  // «Создать файл»: нажатая кнопка исчезает, фокус переходит в редактор, когда он принимает ввод.
  let focusWanted = $state(false);
  $effect(() => {
    if (!focusWanted || !editor || !buffer || buffer.status === "loading") return;
    focusWanted = false;
    focusEditor();
  });
  function focusEditor() {
    void tick().then(() => {
      editor?.focus();
      // Новая вкладка Dockview скрыта, пока не расставлена в следующем кадре.
      if (!section?.contains(document.activeElement)) requestAnimationFrame(() => editor?.focus());
    });
  }
  const clampHeight = (value: number) => Math.max(48, Math.min(value, (section?.clientHeight ?? 400) * 0.7));
  function resizeBacklinks(event: PointerEvent) {
    event.preventDefault();
    const startY = event.clientY, startHeight = backlinksHeight;
    const move = (e: PointerEvent) => backlinksHeight = clampHeight(startHeight + startY - e.clientY);
    const stop = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", stop); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  }
  function resizeBacklinksByKey(event: KeyboardEvent) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    backlinksHeight = clampHeight(backlinksHeight + (event.key === "ArrowUp" ? 24 : -24));
  }
  // Ссылки читаются с диска заново при открытии документа и после каждой записи правок: список не ждёт индексации.
  $effect(() => {
    const path = hit.path, root = project;
    void buffer?.savedAt;
    let cancelled = false;
    backlinksError = "";
    // У вида worktree индекса ссылок нет: список ссылок показывает только основной checkout.
    if (view.wt) { backlinks = null; return; }
    void loadLinks(root, path).then(result => { if (!cancelled) backlinks = result; }).catch(e => { if (!cancelled) backlinksError = e instanceof Error ? e.message : String(e); });
    return () => { cancelled = true; };
  });
  const openPath = (path: string, title: string | undefined, line = 0) => void app.openDocument({ path, title: linkTitle(title, path), first_line: line, last_line: line, ...(view.wt ? { wt: view.wt } : {}) });
  const openIncoming = (item: IncomingLink) => openPath(item.path, item.title, item.lines[0] ?? 0);
  const openOutgoing = (item: OutgoingLink) => { if (item.target) openPath(item.target, item.target_title); else void documentLink.open(view.project, hit.path, item.raw, item.kind === "wiki", view.wt); };
  /** Документы проекта из того же поиска, что и в главном окне (по смыслу), для выбора по `[[`; порядок — как в выдаче. */
  async function semanticLinks(query: string) {
    const output = await call<SearchOutput>("search", { cwd: view.project, project: view.project, ...(view.wt ? { wt: view.wt } : {}), query, modules: [], files: [], limit: 10 });
    const byPath = new Map(linkTargets(app.tree, app.docsRoot).map((target) => [target.path, target]));
    return output.results.flatMap((result) => byPath.get(result.path) ?? []);
  }
  /** Ссылка на другой `.md` открывает его в окне; путь считается от документа, в котором ссылка стоит. */
  function followLink(event: MouseEvent) {
    const link = (event.target as HTMLElement).closest<HTMLElement>("a[data-doc-link], a[data-wiki-link]");
    if (!link) return;
    event.preventDefault();
    void documentLink.open(view.project, hit.path, link.dataset.wikiLink ?? link.dataset.docLink ?? "", link.dataset.wikiLink !== undefined, view.wt);
  }
  /** Свою вкладку закрывает окно: поиск крестика по пути спутал бы копию worktree с основной. Правок здесь нет — файла не было. */
  function closeTab() {
    section?.dispatchEvent(new CustomEvent("bars:close-document", { bubbles: true }));
  }
  /** Файла нет — открываем пустой черновик; на диске он появится при первой правке (editor-design.md, Т-32). */
  function createFile() {
    if (!doc) return;
    setSource(true);
    doc = { ...doc, text: "", missing: false };
    focusWanted = true;
  }
  function scroll(line: number) {
    if (source) { if (line > 0) editor?.scrollToLine(line); return; }
    body?.querySelector("#hit")?.scrollIntoView({ block: "center" });
  }
  /** «Найти в документе»: в рендере редактора нет, поэтому сначала показывается исходный текст. */
  async function findInDocument() {
    if (!doc || doc.missing) return;
    if (!source) { setSource(true); await tick(); }
    editor?.openSearch();
  }
  /** «Исходный текст / рендер»: кнопка с глазом и команда; правки при переключении записываются. */
  async function togglePreview() {
    // Редактор и рендер сменяют друг друга в DOM: без возврата фокуса следующая клавиша ушла бы мимо документа.
    const focused = !!section?.contains(document.activeElement);
    setSource(!source);
    void buffer?.save();
    await tick();
    if (focused && !section?.contains(document.activeElement)) section?.focus({ preventScroll: true });
  }
  /** «Сохранить сейчас»: после ошибки записи — повтор. */
  function saveNow() { return buffer?.status === "error" ? buffer.retry() : buffer?.save(); }
  /** Шпаргалка относится к исходному тексту: из рендера сначала показывается он. */
  function toggleCheat() { cheat = !(source && cheat); setSource(true); }
  const ready = () => doc && !doc.missing ? undefined : "Документ ещё не открыт";
  const saveReason = () => !buffer ? "Документ ещё не открыт"
    : buffer.status === "readonly" ? "Только чтение"
    : buffer.unread ? "Файл не прочитан"
    : buffer.status === "conflict" || buffer.status === "deleted" ? "Сначала выберите, что делать с правками"
    : undefined;
  const documentCommands: Record<string, { run: () => void | Promise<void>; reason: () => string | undefined }> = {
    "document.find": { run: findInDocument, reason: ready },
    "document.preview": { run: togglePreview, reason: ready },
    "document.outline": { run: () => showOutline(!outline), reason: ready },
    "document.links": { run: () => { backlinksOpen = !backlinksOpen; }, reason: () => ready() ?? (view.wt ? "У копии worktree список ссылок не читается" : undefined) },
    "document.save": { run: saveNow, reason: saveReason },
    "document.syntaxHelp": { run: toggleCheat, reason: ready },
  };
  // Клавишу обрабатывает сам документ: так она работает и в отдельном окне, где нет маршрута команд.
  function commandKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat || keybindings.recording) return;
    const id = keybindings.match(event)?.id;
    const command = id ? documentCommands[id] : undefined;
    if (!command || command.reason()) return;
    event.preventDefault();
    void command.run();
  }
  /** Первая видимая строка до смены режима: после неё показывается то же место; 0 — режим не менялся. */
  let carriedLine = 0;
  function setSource(next: boolean) {
    if (next === source) return;
    carriedLine = source ? editor?.topLine() ?? 0 : renderedTopLine();
    source = next;
  }
  // Рендер знает строки исходника только у блоков верхнего уровня: внутри блока место считается по доле высоты.
  const renderedBlocks = () => [...body?.querySelectorAll<HTMLElement>(".md [data-line]") ?? []];
  const blockLines = (block: HTMLElement) => ({ first: Number(block.dataset.line), count: Number(block.dataset.end) - Number(block.dataset.line) + 1 });
  function renderedTopLine(): number {
    if (!body || body.scrollTop <= 0) return 1;
    // Тот же запас, что в редакторе: хвост блока или строки первым не считается.
    const top = body.getBoundingClientRect().top + 4;
    const blocks = renderedBlocks();
    for (const block of blocks) {
      const rect = block.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      const { first, count } = blockLines(block);
      const share = rect.height > 0 ? Math.max(0, top - rect.top) / rect.height : 0;
      return first + Math.min(count - 1, Math.floor(share * count));
    }
    return Number(blocks.at(-1)?.dataset.end ?? 1);
  }
  function showAtTop(line: number) {
    if (source) { editor?.showAtTop(line); return; }
    if (!body) return;
    const block = renderedBlocks().reverse().find(item => blockLines(item).first <= line);
    if (!block || line <= 1) { body.scrollTop = 0; return; }
    const { first, count } = blockLines(block), rect = block.getBoundingClientRect();
    body.scrollTop += rect.top - body.getBoundingClientRect().top + rect.height * Math.min(1, (line - first) / count);
  }
  /** Переход из рендера ждёт редактор: его выполняет прокрутка после смены режима вместо прокрутки к отрывку. */
  let pendingHeading = 0;
  function goToHeading(line: number) {
    if (source) editor?.jumpToLine(line);
    else { pendingHeading = line; setSource(true); }
  }
  /** Команды строки структуры (меню и список действий): переход и ссылка `[[Документ#Заголовок]]`. */
  const headingCommands = (heading: { line: number; label: string }) => ({
    "heading.goTo": { run: () => goToHeading(heading.line) },
    "heading.copyLink": {
      run: async () => {
        const link = headingLinkText(hit.path, heading.label);
        if (!link) throw new Error("Документа нет в дереве проекта");
        await copyText(link); app.flash("Ссылка на заголовок скопирована");
      },
      reason: () => headingLinkText(hit.path, heading.label) ? undefined : "Документа нет в дереве проекта",
    },
  });
  // «Открыть раздел» из выдачи: слова запроса подсвечиваются в отрисованном разделе (в исходнике подсвечиваются строки).
  $effect(() => { void html; const terms = passage.terms; if (terms) void tick().then(() => { const section = body?.querySelector("#hit"); if (section) markTerms(section, terms); }); });
  // Прокрутка к отрывку при открытии и новом отрывке, при смене режима — к прежнему месту; правки текста её не двигают.
  $effect(() => {
    void source; void passage.first_line; void doc;
    void tick().then(() => {
      const carried = carriedLine;
      carriedLine = 0;
      if (source && pendingHeading) { editor?.jumpToLine(pendingHeading); pendingHeading = 0; }
      else if (carried) showAtTop(carried);
      else scroll(passage.first_line);
    });
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions: клавиши всплывают из редактора и элементов документа. -->
<section class="document" bind:this={section} bind:clientWidth={width} tabindex="-1" onkeydown={commandKey} use:commandAdapter={documentCommands} aria-label={hit.title} data-document-path={hit.path} data-wt={view.wt ?? undefined} data-menu-kind={view.wt ? undefined : "file"} data-menu-place={view.wt ? undefined : "render"}>
  <header data-document-path={hit.path} data-menu-kind={view.wt ? undefined : "file"} data-menu-place={view.wt ? undefined : "header"}><div><b title={renamedTitle ?? doc?.title ?? hit.title}>{renamedTitle ?? doc?.title ?? hit.title}</b>{#if view.wt}<span class="wt-tag" data-testid="worktree-tag">worktree · {view.wt}</span>{/if}<small title={hit.path}>{hit.path}</small></div>
    {#if status}<span class="status" role="status" data-status={buffer?.status}>{status}</span>{/if}
    {#if source && buffer && buffer.status !== "readonly" && !buffer.unread}<button class="tool-toggle" title="Панель разметки" aria-label="Панель разметки" aria-pressed={toolbar} onclick={toggleToolbar}>Aa</button>{/if}
    <button title={source ? "Показать рендер" : "Показать исходник"} aria-label="Исходник / рендер" aria-pressed={source} onclick={togglePreview}><Icon name="eye" size={15} /></button>
  </header>
  {#if view.wt}<p class="banner wt-note" role="note">Документ открыт из worktree «{view.wt}»: сохраняется в файл этой копии.</p>{/if}
  {#if error}<p role="alert">Не удалось прочитать документ: {error}</p>
  {:else if !doc}<p role="status">Чтение…</p>
  {:else if doc.missing}<p role="alert">Файл не найден, возможно, его удалили.</p>
    {#if hit.fromSearch}<button onclick={() => { app.openSearch(); void app.search(); }}>Обновить выдачу</button>
    {:else}<button onclick={closeTab}>{app.documentWindow ? "Закрыть окно" : "Закрыть вкладку"}</button> <button onclick={createFile} title="Пустой документ; файл появится на диске при первой правке">Создать файл</button>{/if}
  {:else}
    {#if buffer && (buffer.status === "error" || buffer.status === "conflict" || buffer.status === "deleted" || buffer.status === "readonly")}
      <p class="banner" role="alert" data-status={buffer.status}>{buffer.unread ? `Файл не прочитан: ${buffer.message}` : buffer.message}
        {#if buffer.unread} <button onclick={() => void buffer?.retry()}>Повторить</button>
        {:else if buffer.status === "error"} Черновик остался в окне, он не записан. <button onclick={() => void buffer?.retry()}>Повторить</button>
        {:else if buffer.status === "deleted"} {buffer.dirty ? "Правки остались в окне, пока вы не выберете." : "Текст остался в окне."}
          <button onclick={() => void buffer?.restore()}>Записать заново</button>
          <button onclick={closeDeleted}>{buffer.dirty ? "Отбросить правки" : app.documentWindow ? "Закрыть окно" : "Закрыть вкладку"}</button>
        {:else if buffer.status === "conflict"} Правки в окне не записываются, пока вы не выберете версию.
          <button onclick={() => void buffer?.keepMine()}>Оставить мою версию</button>
          <button onclick={() => void buffer?.takeDisk()}>Взять версию с диска</button>
          <button onclick={() => void buffer?.saveBeside()}>Сохранить мою рядом</button>{/if}
      </p>
    {/if}
    {#if buffer?.notice}<p class="banner notice" role="status">{buffer.notice} <button aria-label="Скрыть сообщение" onclick={() => { if (buffer) buffer.notice = ""; }}>×</button></p>{/if}
    {#if source && toolbar && buffer && buffer.status !== "readonly" && !buffer.unread}
      <div class="tools" role="toolbar" aria-label="Помощники разметки">
        {#each helpers as [id, text, style]}<button class={style} title={helperTitle(id)} aria-label={helperTitle(id)} onmousedown={(e) => e.preventDefault()} onclick={() => helper(id)}>{text}</button>{/each}
        <button class="help" title="Шпаргалка по синтаксису" aria-label="Шпаргалка по синтаксису" aria-expanded={cheat} onmousedown={(e) => e.preventDefault()} onclick={() => cheat = !cheat}>?</button>
      </div>
    {/if}
    {#if source && cheat}<div class="cheat" role="note"><code># Заголовок</code> · <code>**жирный**</code> · <code>*курсив*</code> · <code>`код`</code> · <code>- пункт</code> · <code>1. пункт</code> · <code>- [ ] задача</code> · <code>&gt; цитата</code> · <code>[текст](путь.md)</code> · <code>| а | б |</code> — таблица; <code>Tab</code> переходит по ячейкам, <code>Enter</code> продолжает список. <button aria-label="Скрыть шпаргалку" onclick={() => cheat = false}>×</button></div>{/if}
    <!-- Структура лежит в области текста: плашки, панель разметки и шапка остаются над ней. -->
    <div class="editor-area">
    <div class="body" class:editing={source} bind:this={body} data-document-path={hit.path} data-menu-kind={view.wt ? (source ? "editor" : undefined) : source ? "editor" : "file"} data-menu-place={view.wt ? (source ? "editor" : undefined) : source ? "editor" : "render"}>
      {#if source}<Editor bind:this={editor} text={text} historyVersion={buffer?.historyVersion ?? 0} links={() => linkTargets(app.tree, app.docsRoot)} semantic={semanticLinks} readonly={!buffer || buffer.status === "readonly" || buffer.status === "loading" || buffer.unread} hit={range} oninput={(value) => { found = null; buffer?.edit(value); }} />
      {:else}<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions --><div class="md" onclick={followLink}>{@html html}</div>{/if}
    </div>
    {#if outline}<nav class="outline" aria-label="Структура документа"><button class="close" aria-label="Скрыть структуру" onclick={() => showOutline(false)}>×</button>{#each headings as h (`${h.line}:${h.label}`)}<button style:padding-left={`${4 + (h.level - 1) * 8}px`} data-menu-kind="heading" use:commandAdapter={headingCommands(h)} onclick={() => goToHeading(h.line)}>{h.label}</button>{:else}{#if buffer?.status !== "loading"}<p>В документе нет заголовков</p>{/if}{/each}</nav>
    {:else}<button class="outline-open" title="Показать структуру" onclick={() => showOutline(true)}>☷</button>{/if}
    </div>
    <footer class="backlinks" aria-label="Ссылки документа">
      {#if backlinksOpen}<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
        <div class="bl-grip" role="separator" aria-orientation="horizontal" aria-label="Высота панели ссылок" tabindex="0" onpointerdown={resizeBacklinks} onkeydown={resizeBacklinksByKey}></div>{/if}
      <button class="bl-head" aria-expanded={backlinksOpen} onclick={() => backlinksOpen = !backlinksOpen}>Ссылки{backlinks ? ` · входящих ${backlinks.incoming.length}, исходящих ${backlinks.outgoing.length}` : ""}</button>
      {#if backlinksOpen}<div class="bl-list" style:height="{backlinksHeight}px">
        {#if view.wt}<p class="bl-note">У копии worktree список ссылок не читается.</p>
        {:else if backlinksError}<p class="bl-note" role="alert">Не удалось получить ссылки: {backlinksError}</p>
        {:else if !backlinks}<p class="bl-note" role="status">Чтение…</p>
        {:else if !backlinks.known}<p class="bl-note">Документа нет среди файлов проекта на диске.</p>
        {:else}
          <h4 class="bl-group">Ссылаются на этот документ</h4>
          {#if backlinks.incoming.length}<ul>{#each backlinks.incoming as item (item.path)}<li data-document-path={item.path} data-document-line={item.lines[0] ?? 0} data-menu-kind="file" data-menu-place="card"><button onclick={() => openIncoming(item)} title={item.path}><span class="bl-title">{linkTitle(item.title, item.path)}</span><small>{item.path}{item.lines.length ? ` · строки ${item.lines.join(", ")}` : ""}</small></button></li>{/each}</ul>
          {:else}<p class="bl-note">На этот документ никто не ссылается.</p>{/if}
          <h4 class="bl-group">Этот документ ссылается</h4>
          {#if backlinks.outgoing.length}<ul>{#each backlinks.outgoing as item (item.line + item.raw + item.kind)}<li data-menu-kind="link" data-doc-link={item.kind === "wiki" ? undefined : item.raw} data-wiki-link={item.kind === "wiki" ? item.raw : undefined} data-link-text={item.text} data-link-target={item.target}>
            {#if item.broken}<button class="bl-broken" onclick={() => openOutgoing(item)} title="Создать документ «{item.raw}»"><span class="bl-title">{item.text || item.raw}</span><small>ссылка в никуда · строка {item.line}</small></button>
            {:else}<button onclick={() => openOutgoing(item)} title={item.target}><span class="bl-title">{linkTitle(item.target_title, item.target ?? item.raw)}</span><small>{item.target} · строка {item.line}</small></button>{/if}
          </li>{/each}</ul>
          {:else}<p class="bl-note">В документе нет ссылок на другие документы.</p>{/if}
        {/if}
      </div>{/if}
    </footer>
  {/if}
</section>

<style>
  .document { position: relative; display: flex; flex-direction: column; height: 100%; background: var(--panel); min-width: 0; min-height: 0; }
  .document:focus { outline: none; }
  header { display: flex; gap: 8px; align-items: center; border-bottom: 1px solid var(--line); padding: 6px 10px; }
  header div { flex: 1; min-width: 0; } b, small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } b { font-size: var(--fs-base); } small { font: var(--fs-xs) var(--mono); color: var(--muted); }
  button { border: 0; background: transparent; color: var(--muted); padding: 3px 6px; border-radius: var(--r-xs); } button:hover { background: var(--accent-soft); color: var(--accent-text); }
  .editor-area { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .body { flex: 1; overflow: auto; padding: 10px 14px 60px; min-height: 0; }
  .body.editing { padding: 0; overflow: hidden; }
  .tools { display: flex; flex-wrap: wrap; gap: 2px; padding: 3px 8px; border-bottom: 1px solid var(--line); }
  .tools button { min-width: 26px; font-size: var(--fs-sm); } .tools .bold { font-weight: 700; } .tools .italic { font-style: italic; }
  .tool-toggle[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); } .tool-toggle { font-size: var(--fs-xs); }
  .cheat { padding: 6px 10px; font-size: var(--fs-sm); line-height: 1.7; background: var(--panel-2); border-bottom: 1px solid var(--line); } .cheat code { font: var(--fs-xs) var(--mono); } .cheat button { float: right; }
  .status { font-size: var(--fs-xs); color: var(--muted); white-space: nowrap; } .status[data-status="error"], .status[data-status="conflict"] { color: var(--bad); }
  /* `display` и радиус перебивают общий `.banner` из states.css: его flex уводил кнопки узкой панели за край. */
  .banner { display: block; border-radius: 0; margin: 0; padding: 6px 10px; font-size: var(--fs-sm); background: var(--accent-soft); border-bottom: 1px solid var(--line); } .banner button { color: var(--accent-text); text-decoration: underline; white-space: nowrap; }
  .md { font-size: var(--fs-sm); line-height: 1.65; overflow-wrap: anywhere; } .md :global(h1) { font-size: var(--fs-md); } .md :global(h2), .md :global(h3) { font-size: var(--fs-base); }
  .md :global(.a) { color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; text-decoration-thickness: 1px; }
  .md :global(span.a) { text-decoration: none; }
  .md :global(a.a) { cursor: pointer; }
  .md :global(pre) { overflow: auto; background: var(--panel-2); padding: 8px; } .md :global(table) { border-collapse: collapse; } .md :global(td), .md :global(th) { border: 1px solid var(--line); padding: 4px; }
  .md :global(mark) { background: var(--accent-soft); color: inherit; border-radius: var(--r-xs); box-shadow: inset 0 -2px 0 var(--accent); }
  .md :global(.hit) { background: var(--accent-soft); border-left: 3px solid var(--accent); padding: 4px 8px; } .md :global(.hitlabel) { font-size: var(--fs-xs); color: var(--accent-text); }
  .backlinks { border-top: 1px solid var(--line); background: var(--panel); position: relative; padding: 0 10px; }
  .bl-list { overflow: auto; padding-bottom: 6px; }
  .bl-grip { position: absolute; left: 0; right: 0; top: -3px; height: 6px; cursor: row-resize; touch-action: none; z-index: 1; } .bl-grip:hover, .bl-grip:focus-visible { background: var(--accent-soft); outline: none; }
  .bl-head { display: block; width: 100%; text-align: left; font-size: var(--fs-sm); font-weight: 600; color: var(--text); padding: 4px 2px; }
  .backlinks ul { list-style: none; margin: 0; padding: 0; }
  .backlinks li button { display: block; width: 100%; text-align: left; padding: 3px 4px; color: var(--accent-text); }
  .bl-title { display: block; font-size: var(--fs-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bl-group { margin: 6px 4px 2px; font-size: var(--fs-xs); font-weight: 600; color: var(--muted); }
  .bl-broken { display: block; padding: 3px 4px; color: var(--muted); }
  .bl-broken .bl-title { text-decoration: line-through; }
  .bl-note { margin: 2px; font-size: var(--fs-sm); color: var(--muted); }
  .outline { position: absolute; right: 10px; top: 6px; width: 150px; max-height: 36%; overflow: auto; padding: 5px; border: 1px solid var(--line); border-radius: var(--r-sm); background: color-mix(in srgb, var(--panel) 90%, transparent); box-shadow: var(--shadow); }
  .outline button { display: block; width: 100%; text-align: left; font-size: var(--fs-xs); padding: 2px 4px; } .outline .close { width: auto; margin-left: auto; } .outline p { margin: 0; padding: 2px 4px; font-size: var(--fs-xs); color: var(--muted); } .outline-open { position: absolute; right: 10px; top: 6px; background: var(--panel-2); }
  .wt-tag { display: inline-block; margin-left: 8px; padding: 0 6px; border: 1px solid var(--accent); border-radius: var(--r-pill); background: var(--accent-soft); color: var(--accent-text); font-size: var(--fs-xs); line-height: 18px; vertical-align: middle; }
  .wt-note { margin: 6px 8px; padding: 6px 8px; border: 1px solid var(--line-2); border-radius: var(--r-md); color: var(--muted); font-size: var(--fs-sm); }
</style>
