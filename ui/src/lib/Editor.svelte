<script lang="ts">
  // Редактор исходного Markdown на CodeMirror 6 (Т-29, ADR-0005). Текст и запись — в буфере `editors`;
  // здесь только вид: подсветка CommonMark и GFM, продолжение списков, автопары, подсветка найденного отрывка.
  import { onMount, untrack } from "svelte";
  import { Annotation, Compartment, EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
  import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
  import { defaultKeymap, history, historyKeymap, redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
  import { getSearchQuery, openSearchPanel, search, searchKeymap } from "@codemirror/search";
  import { autocompletion, closeBrackets, closeBracketsKeymap, startCompletion, type CompletionContext } from "@codemirror/autocomplete";
  import { markdown, markdownKeymap, markdownLanguage } from "@codemirror/lang-markdown";
  import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
  import { languages } from "@codemirror/language-data";
  import { tags } from "@lezer/highlight";
  import { commandAdapter } from "./command-adapters";
  import { deleteStarPair, editorCommands, moveInTable, starInput } from "./editor-commands";
  import { linkOptions, semanticOptions, type LinkOption, type LinkTarget } from "./link-picker";

  let { text, historyVersion = 0, readonly = false, hit = null, label = "Редактор Markdown", links = () => [], semantic, oninput }: {
    text: string;
    historyVersion?: number;
    readonly?: boolean;
    /** Документы проекта для выбора по `[[` (Т-30). */
    links?: () => LinkTarget[];
    /** Документы из поиска по смыслу по набранному после `[[`; показываются ниже совпадений по названию. */
    semantic?: (query: string) => Promise<LinkTarget[]>;
    /** Найденный отрывок, строки с 1; подсветка снимается первой правкой. */
    hit?: { first: number; last: number; column?: number; length?: number } | null;
    label?: string;
    oninput: (text: string) => void;
  } = $props();

  let host = $state<HTMLDivElement>();
  let view: EditorView | undefined;
  /** Последний текст, который редактор сам отдал наружу: возврат его через `text` не перезаписывает документ. */
  let echoed = untrack(() => text);
  let loadedVersion = untrack(() => historyVersion);
  const external = Annotation.define<boolean>();
  const undoHistory = new Compartment();
  const editable = new Compartment();
  const setHit = StateEffect.define<{ from: number; to: number; exact?: boolean } | null>();
  class FoundLabel extends WidgetType {
    readonly first: number;
    readonly last: number;
    /** Снятая подпись: невидима, но держит высоту, чтобы текст под курсором не прыгал. */
    readonly spent: boolean;
    constructor(first: number, last: number, spent = false) { super(); this.first = first; this.last = last; this.spent = spent; }
    eq(other: FoundLabel) { return this.first === other.first && this.last === other.last && this.spent === other.spent; }
    toDOM() {
      const node = document.createElement('div');
      node.className = this.spent ? 'cm-found-gap' : 'cm-found-label';
      if (this.spent) node.setAttribute('aria-hidden', 'true');
      node.textContent = this.first === this.last ? 'строка ' + this.first + ' · найдено' : 'строки ' + this.first + '–' + this.last + ' · найдено';
      return node;
    }
  }
  const labelAt = (widget: FoundLabel, pos: number) => Decoration.widget({ widget, block: true, side: -1 }).range(pos);
  /** Снимает подсветку, оставляя на месте подписи пустое место той же высоты. */
  function spend(value: DecorationSet, tr: Transaction): DecorationSet {
    const left = [];
    for (const range = value.iter(); range.value; range.next()) {
      const widget: unknown = range.value.spec.widget;
      if (!(widget instanceof FoundLabel)) continue;
      const line = tr.state.doc.lineAt(tr.changes.mapPos(range.from, -1));
      left.push(labelAt(new FoundLabel(widget.first, widget.last, true), line.from));
    }
    return Decoration.set(left);
  }
  function isSpent(value: DecorationSet): boolean {
    const widget: unknown = value.iter().value?.spec.widget;
    return widget instanceof FoundLabel && widget.spent;
  }
  const hitField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const effect of tr.effects) {
        if (!effect.is(setHit)) continue;
        // Место держит только подпись, снятая правкой; без правки отрывок уходит вместе с местом.
        if (!effect.value) return tr.docChanged || isSpent(value) ? spend(value, tr) : Decoration.none;
        const first = tr.state.doc.lineAt(effect.value.from);
        const last = tr.state.doc.lineAt(effect.value.to);
        const marks = [labelAt(new FoundLabel(first.number, last.number), first.from)];
        if (effect.value.exact) {
          marks.push(Decoration.line({ class: effect.value.to === effect.value.from ? 'cm-hit cm-found-line' : 'cm-found-line' }).range(first.from));
          if (effect.value.to > effect.value.from) marks.push(Decoration.mark({ class: 'cm-hit' }).range(effect.value.from, effect.value.to));
          return Decoration.set(marks, true);
        }
        for (let n = first.number; n <= last.number; n++) {
          marks.push(Decoration.line({ class: "cm-hit cm-found-line" }).range(tr.state.doc.line(n).from));
        }
        return Decoration.set(marks, true);
      }
      if (!tr.docChanged) return value;
      // Замена текста с диска переписывает документ целиком: месту подписи держаться не за что.
      return tr.annotation(external) ? Decoration.none : spend(value, tr);
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  /** Строка, на которую перешли из структуры документа: подсветка без движения до таймера или первой правки. */
  const setJump = StateEffect.define<number | null>();
  const jumpField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const effect of tr.effects) {
        if (effect.is(setJump)) return effect.value === null ? Decoration.none : Decoration.set([Decoration.line({ class: "cm-jump" }).range(effect.value)]);
      }
      return tr.docChanged ? Decoration.none : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  let jumpTimer: ReturnType<typeof setTimeout> | undefined;

  const style = HighlightStyle.define([
    { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontWeight: "700", color: "var(--text)" },
    { tag: tags.strong, fontWeight: "700" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.strikethrough, textDecoration: "line-through" },
    { tag: [tags.link, tags.url], color: "var(--accent-text)" },
    { tag: tags.monospace, background: "var(--panel-2)" },
    { tag: tags.quote, color: "var(--muted)" },
    { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], color: "var(--muted)" },
    { tag: tags.comment, color: "var(--muted)" },
    { tag: [tags.keyword, tags.string, tags.number, tags.atom, tags.bool], color: "var(--accent-text)" },
  ]);

  const theme = EditorView.theme({
    "&": { height: "100%", background: "var(--panel)", color: "var(--text)", fontSize: "12px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.65", overflow: "auto" },
    ".cm-content": { padding: "10px 14px 60px", caretColor: "var(--accent)" },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { background: "var(--accent-soft)" },
    ".cm-hit": { background: "var(--accent-soft)" },
    ".cm-found-line": { borderLeft: "2px solid var(--accent)" },
    ".cm-jump": { background: "var(--accent-soft)" },
    ".cm-found-label, .cm-found-gap": { fontFamily: "var(--sans)", fontSize: "11px", color: "var(--accent-text)", padding: "3px 8px", borderLeft: "2px solid var(--accent)", background: "var(--accent-soft)" },
    ".cm-found-gap": { visibility: "hidden" },
    ".cm-panels": { background: "var(--panel-2)", color: "var(--text)" },
    ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--line)" },
    // Тема окна меняется на ходу, поэтому редактор не объявлен тёмным: всплывающие списки берут цвета окна здесь.
    ".cm-tooltip": { background: "var(--panel)", color: "var(--text)", border: "1px solid var(--line-2)" },
    ".cm-tooltip-autocomplete ul li[aria-selected]": { background: "var(--accent-soft)", color: "var(--text)" },
    ".cm-panel.cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px", padding: "6px 30px 6px 10px", fontFamily: "var(--sans)" },
    ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label": { margin: "0", fontSize: "11.5px" },
    ".cm-panel.cm-search label": { display: "inline-flex", alignItems: "center", gap: "4px", color: "var(--muted)" },
    ".cm-search-status": { fontSize: "var(--fs-xs)", color: "var(--muted)", minWidth: "7em" },
    ".cm-textfield": { background: "var(--panel)", color: "var(--text)", border: "1px solid var(--line)", borderRadius: "5px", padding: "2px 6px" },
    ".cm-textfield:focus": { borderColor: "var(--accent)", outline: "none" },
    ".cm-button": { background: "var(--panel)", backgroundImage: "none", color: "var(--muted)", border: "1px solid var(--line)", borderRadius: "5px", padding: "2px 8px" },
    ".cm-button:hover": { background: "var(--accent-soft)", color: "var(--accent-text)" },
    ".cm-panel.cm-search [name=close]": { color: "var(--muted)", fontSize: "16px", top: "6px", right: "8px" },
    // Панель только ищет: замену CodeMirror не показываем.
    ".cm-panel.cm-search br, .cm-panel.cm-search [name=replace], .cm-panel.cm-search [name=replaceAll]": { display: "none" },
    ".cm-searchMatch": { background: "var(--mid-soft)" },
    ".cm-searchMatch.cm-searchMatch-selected": { background: "var(--accent-soft)", outline: "1px solid var(--accent)" },
  });

  const phrases = EditorState.phrases.of({
    "Find": "Найти в документе",
    "next": "Дальше",
    "previous": "Назад",
    "all": "Выделить все",
    "match case": "Регистр",
    "regexp": "Регулярное выражение",
    "by word": "Слово целиком",
    "close": "Закрыть",
    "current match": "текущее совпадение",
    "on line": "в строке",
  });

  /** Больше не считаем: в панели «999+». */
  const MATCH_LIMIT = 999;

  /** Строка панели поиска: «3 из 7», без выбранного совпадения — «Найдено: 7», при нуле — «Не найдено». */
  function searchStatusText(state: EditorState): string {
    const query = getSearchQuery(state);
    if (!query.search) return "";
    if (!query.valid) return "Ошибка в выражении";
    const { from, to } = state.selection.main;
    const cursor = query.getCursor(state);
    let total = 0, current = 0;
    for (let step = cursor.next(); !step.done && total <= MATCH_LIMIT; step = cursor.next()) {
      total++;
      if (step.value.from === from && step.value.to === to) current = total;
    }
    if (!total) return "Не найдено";
    const shown = total > MATCH_LIMIT ? `${MATCH_LIMIT}+` : String(total);
    return current && current <= MATCH_LIMIT ? `${current} из ${shown}` : `Найдено: ${shown}`;
  }

  const searchStatus = ViewPlugin.fromClass(class {
    update(update: ViewUpdate) {
      // Панель CodeMirror появляется в том же обновлении: дописываем строку после него.
      const { view } = update;
      if (!update.docChanged && !update.selectionSet && !update.transactions.some((tr) => tr.effects.length)) return;
      queueMicrotask(() => {
        const field = view.dom.querySelector(".cm-search [name=search]");
        if (!field) return;
        let status = view.dom.querySelector<HTMLElement>(".cm-search-status");
        if (!status) {
          status = document.createElement("span");
          status.className = "cm-search-status";
          status.setAttribute("role", "status");
          field.after(status);
        }
        const text = searchStatusText(view.state);
        if (status.textContent !== text) status.textContent = text;
      });
    }
  });

  const placement = (pos: number) => EditorView.scrollIntoView(pos, { y: "center" });

  /** Ставит курсор в начало строки (с 1) и прокручивает к ней. */
  export function scrollToLine(line: number): void {
    if (!view) return;
    const doc = view.state.doc;
    const info = doc.line(Math.min(Math.max(1, line), doc.lines));
    view.dispatch({ selection: { anchor: info.from }, effects: placement(info.from) });
  }

  /** Запас в px: строка, от которой у верхнего края виден только хвост, первой видимой не считается. */
  const TOP_SLACK = 4;

  /** Первая видимая строка (с 1): её переносит переключение «исходник / рендер». */
  export function topLine(): number {
    if (!view) return 1;
    const height = view.scrollDOM.getBoundingClientRect().top - view.documentTop + TOP_SLACK;
    return view.state.doc.lineAt(view.lineBlockAtHeight(height).from).number;
  }

  /** Ставит строку (с 1) к верхнему краю и курсор в её начало. */
  export function showAtTop(line: number): void {
    if (!view) return;
    const doc = view.state.doc;
    const info = doc.line(Math.min(Math.max(1, line), doc.lines));
    view.dispatch({ selection: { anchor: info.from }, effects: EditorView.scrollIntoView(info.from, { y: "start", yMargin: 0 }) });
  }

  /** Переход к заголовку: то же, что `scrollToLine`, и строка подсвечивается на 1,2 с. */
  export function jumpToLine(line: number): void {
    if (!view) return;
    scrollToLine(line);
    clearTimeout(jumpTimer);
    view.dispatch({ effects: setJump.of(view.state.selection.main.head) });
    jumpTimer = setTimeout(() => view?.dispatch({ effects: setJump.of(null) }), 1200);
  }

  export function focus(): void {
    view?.focus();
  }

  /** «Найти в документе»: открывает панель поиска CodeMirror или возвращает фокус в её поле. */
  export function openSearch(): void {
    if (view) openSearchPanel(view);
  }

  /** Выполняет команду разметки `editor.*`; без вида или в документе только для чтения ничего не делает. */
  export function run(id: string): boolean {
    if (!view || readonly) return false;
    return editorCommands[id]?.(view) ?? false;
  }

  /** `[[` открывает выбор документа; закрывающие `]]`, которые поставил автопар, уходят вместе с набранным. */
  const SEMANTIC_DELAY = 250, SEMANTIC_MIN = 3;

  function linkResult(context: CompletionContext, before: { from: number }, options: LinkOption[], base: number) {
    if (!options.length) return null;
    const after = context.state.sliceDoc(context.pos, context.pos + 2);
    const tail = after === "]]" ? 2 : 0;
    return {
      from: before.from,
      to: context.pos,
      filter: false,
      options: options.map((option, index) => ({
        label: option.label,
        detail: option.detail,
        type: option.create ? "text" : "file",
        boost: base - index,
        apply: (v: EditorView, _c: unknown, from: number, to: number) => {
          v.dispatch({
            changes: { from, to: to + tail, insert: option.insert },
            selection: { anchor: from + option.insert.length },
            userEvent: "input.complete",
          });
        },
      })),
    };
  }

  // Поиск по смыслу идёт в фоне по паузе в наборе: список сразу показывает совпадения по названию, а документы
  // из поиска дописываются ниже, когда ответ пришёл. «Создать ссылку» всегда последняя.
  let semanticState: { query: string; found: LinkTarget[] | null } = { query: "", found: null };
  let semanticTimer: ReturnType<typeof setTimeout> | undefined;

  function requestSemantic(query: string): void {
    if (!semantic || semanticState.query === query) return;
    semanticState = { query, found: null };
    clearTimeout(semanticTimer);
    semanticTimer = setTimeout(() => {
      semantic(query).then((found) => {
        if (semanticState.query !== query) return;
        semanticState = { query, found };
        if (view) startCompletion(view);
      }).catch(() => { /* поиск недоступен: остаются совпадения по названию */ });
    }, SEMANTIC_DELAY);
  }

  /** Совпадения по названию, имени и пути — сразу, затем документы из поиска по смыслу, в конце «Создать ссылку». */
  function linkSource(context: CompletionContext) {
    if (readonly) return null;
    const before = context.matchBefore(/\[\[[^\][\n]*/);
    if (!before) return null;
    const query = before.text.slice(2).trim();
    const all = links();
    const local = linkOptions(all, query);
    let options = local;
    if (semantic && query.length >= SEMANTIC_MIN) {
      requestSemantic(query);
      if (semanticState.query === query && semanticState.found) {
        options = [...local.filter((o) => !o.create), ...semanticOptions(all, semanticState.found, local), ...local.filter((o) => o.create)];
      }
    }
    return linkResult(context, before, options, 1000);
  }

  const READONLY = "Документ только для чтения";
  const NO_SELECTION = "Нет выделенного текста";
  const selected = () => view ? view.state.selection.ranges.filter((range) => !range.empty).map((range) => view!.state.sliceDoc(range.from, range.to)).join("\n") : "";
  // Правка текста для меню документа (ISS-57): сочетания остаются штатными, команды лишь дублируют их пунктами.
  const textCommands = {
    "text.undo": { reason: () => readonly ? READONLY : view && undoDepth(view.state) ? undefined : "Нечего отменять", run: () => { if (view) { undo(view); view.focus(); } } },
    "text.redo": { reason: () => readonly ? READONLY : view && redoDepth(view.state) ? undefined : "Нечего повторять", run: () => { if (view) { redo(view); view.focus(); } } },
    "text.cut": { reason: () => readonly ? READONLY : selected() ? undefined : NO_SELECTION, run: async () => {
      const text = selected();
      if (!view || !text) return;
      await navigator.clipboard.writeText(text);
      view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.cut", scrollIntoView: true });
      view.focus();
    } },
    "text.copy": { reason: () => selected() ? undefined : NO_SELECTION, run: async () => { await navigator.clipboard.writeText(selected()); view?.focus(); } },
    "text.paste": { reason: () => readonly ? READONLY : undefined, run: async () => {
      if (!view) return;
      let text: string;
      try { text = await navigator.clipboard.readText(); } catch { throw new Error("Не удалось прочитать буфер обмена — вставьте клавишами Ctrl+V"); }
      view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.paste", scrollIntoView: true });
      view.focus();
    } },
    "text.selectAll": { reason: () => undefined, run: () => { if (view) { selectAll(view); view.focus(); } } },
  };
  const adapter = {
    ...Object.fromEntries(Object.keys(editorCommands).map((id) => [id, {
      run: () => { run(id); },
      reason: () => (readonly ? "Документ только для чтения" : undefined),
    }])),
    ...textCommands,
  };

  function showHit(next: { first: number; last: number; column?: number; length?: number } | null): void {
    if (!view) return;
    const doc = view.state.doc;
    if (!next || next.first < 1 || next.first > doc.lines) {
      view.dispatch({ effects: setHit.of(null) });
      return;
    }
    const line = doc.line(next.first);
    const from = Math.min(line.to, line.from + Math.max(0,(next.column ?? 1)-1));
    const to = next.column !== undefined ? Math.min(line.to,from+(next.length ?? 0)) : doc.line(Math.min(Math.max(next.last, next.first), doc.lines)).to;
    view.dispatch({ effects: [setHit.of({ from, to, exact:next.column !== undefined }), placement(from)] });
  }

  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          undoHistory.of(history()),
          phrases,
          search(),
          searchStatus,
          closeBrackets(),
          autocompletion({ override: [linkSource], icons: false, defaultKeymap: true }),
          syntaxHighlighting(style),
          markdown({ base: markdownLanguage, codeLanguages: languages }),
          keymap.of([
            { key: "Tab", run: (v) => !readonly && moveInTable(v, 1) },
            { key: "Shift-Tab", run: (v) => !readonly && moveInTable(v, -1) },
            { key: "Backspace", run: (v) => !readonly && deleteStarPair(v) },
            ...closeBracketsKeymap,
            ...markdownKeymap,
            // Из поиска берутся только F3 и Escape: Mod-f принадлежит команде `document.find` реестра клавиатуры.
            ...searchKeymap.filter((binding) => binding.key === "F3" || binding.key === "Escape"),
            // Mod-i — выбор родителя; сочетание отдано команде «Курсив» из реестра клавиатуры.
            ...defaultKeymap.filter((binding) => binding.key !== "Mod-i"),
            ...historyKeymap,
          ]),
          EditorView.inputHandler.of((v, from, to, input) => !readonly && starInput(v, from, to, input)),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": label }),
          editable.of([EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)]),
          hitField,
          jumpField,
          theme,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || update.transactions.some((tr) => tr.annotation(external))) return;
            echoed = update.state.doc.toString();
            oninput(echoed);
          }),
        ],
      }),
    });
    return () => { clearTimeout(jumpTimer); view?.destroy(); };
  });

  $effect(() => {
    const next = text;
    const version = historyVersion;
    if (!view || (next === echoed && version === loadedVersion)) return;
    echoed = next;
    loadedVersion = version;
    // Чтение с диска вернуло тот же текст: найденный отрывок и прокрутка остаются, сбрасывается только отмена.
    if (view.state.doc.toString() === next) {
      view.dispatch({ effects: undoHistory.reconfigure([]) });
      view.dispatch({ effects: undoHistory.reconfigure(history()) });
      return;
    }
    // Перечитанный с диска текст заменяет документ, курсор остаётся на прежнем смещении.
    const { anchor, head } = view.state.selection.main;
    const end = next.length;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: next },
      selection: { anchor: Math.min(anchor, end), head: Math.min(head, end) },
      annotations: [external.of(true), Transaction.addToHistory.of(false)],
      // Удаление поля history очищает и отмену, и повтор; одной addToHistory недостаточно.
      effects: undoHistory.reconfigure([]),
    });
    view.dispatch({ effects: undoHistory.reconfigure(history()) });
  });

  $effect(() => {
    const locked = readonly;
    view?.dispatch({ effects: editable.reconfigure([EditorState.readOnly.of(locked), EditorView.editable.of(!locked)]) });
  });

  $effect(() => {
    showHit(hit ? { ...hit } : null);
  });
</script>

<div class="editor" bind:this={host} use:commandAdapter={adapter}></div>

<style>
  .editor { height: 100%; min-height: 0; }
  .editor :global(.cm-editor) { height: 100%; }
</style>
