<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { keybindings } from './keybindings.svelte';
  import { catalog, bindingFor, conflicts, contextTitles, defaultBinding, fromEvent, invalid, label, platform, signature, validate, type Binding, type Overrides } from './keybindings';
  const stored = () => JSON.stringify(keybindings.snapshot.profile.platforms[platform] ?? {});
  const saved = keybindings.draft;
  let base = $state(saved?.base ?? stored());
  let draft = $state<Overrides>(saved ? structuredClone(saved.bindings) : JSON.parse(stored()));
  let revision = $state(saved?.revision ?? keybindings.snapshot.profile.revision), recovery = $state<string | null>(saved?.recovery ?? null);
  let query = $state(''), category = $state(''), changed = $state(false), editing = $state(''), candidate = $state<Binding | null>(null), error = $state(''), saving = $state(false), resetOpen = $state(false);
  const categories = [...new Set(catalog.map(c => c.category))];
  const problems = $derived(validate(draft, platform));
  const dirty = $derived(JSON.stringify(draft) !== stored() || recovery !== null);
  // Свои правки, а не расхождение с картой другого окна: только их и храним между заходами на вкладку.
  const edited = $derived(JSON.stringify(draft) !== base || recovery !== null);
  let owned = saved !== null;
  $effect(() => {
    if (edited) { keybindings.draft = { bindings: $state.snapshot(draft), revision, recovery, base }; owned = true; }
    else if (owned) { keybindings.draft = null; owned = false; }
  });
  const rows = $derived(catalog.filter(c => (!category || c.category === category) && (!changed || Object.hasOwn(draft, c.id)) && `${c.title} ${c.id} ${c.category} ${label(bindingFor(c, draft, platform))}`.toLowerCase().includes(query.toLowerCase())));
  const unknown = $derived(Object.keys(draft).filter(id => !catalog.some(c => c.id === id)));
  const stale = $derived(revision !== keybindings.snapshot.profile.revision);
  const candidateError = $derived(candidate ? invalid(candidate, platform) : 'Нажмите сочетание');
  const collision = $derived(candidate ? conflicts({ ...draft, [editing]: candidate }, platform).filter(pair => pair.some(c => c.id === editing)) : []);
  function stop() { editing = ''; candidate = null; keybindings.recording = false; }
  function resetDraft() { stop(); base = stored(); draft = JSON.parse(base); revision = keybindings.snapshot.profile.revision; recovery = null; error = ''; }
  function record(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph') || ['Dead','Process'].includes(event.key)) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stop(); return; }
    if (event.key === 'Tab') return;
    if (event.target instanceof HTMLButtonElement && ['Enter',' '].includes(event.key)) return;
    const binding = fromEvent(event);
    if (!binding) { error = 'Клавиша не распознана или идёт ввод IME/AltGr'; return; }
    event.preventDefault(); event.stopPropagation(); candidate = binding; error = '';
    // Enter должен подтверждать запись, а не нажимать «Отмену». При конфликте «Принять» выключена: фокус остаётся в диалоге на «Отмене».
    const dialog = event.currentTarget as HTMLElement;
    void tick().then(() => {
      const ready = dialog.querySelector<HTMLButtonElement>('[data-accept]:not(:disabled)');
      (ready ?? dialog.querySelector<HTMLButtonElement>('[data-cancel]'))?.focus();
    });
  }
  function accept(replace = false) {
    if (!candidate || candidateError || collision.length && !replace) return;
    const next = { ...draft };
    if (replace) for (const pair of collision) for (const c of pair) if (c.id !== editing) next[c.id] = null;
    const command = catalog.find(c => c.id === editing)!;
    if (signature(candidate) === signature(defaultBinding(command, platform))) delete next[editing]; else next[editing] = candidate;
    draft = next; stop();
  }
  async function save() { saving = true; error = ''; try { await keybindings.save($state.snapshot(draft), revision, recovery); resetDraft(); } catch (e) { error = e instanceof Error ? e.message : String(e); } finally { saving = false; } }
  onDestroy(() => { keybindings.recording = false; });
  const SAVE: Binding = { code: 'KeyS', modifiers: [platform === 'macos' ? 'Meta' : 'Control'] };
  let saveButton = $state<HTMLButtonElement>();
  // Страница живёт только на экране настроек, рабочая область под ним inert: клавиша своя при любом фокусе.
  function saveKey(event: KeyboardEvent) {
    const pressed = fromEvent(event);
    if (event.defaultPrevented || !pressed || signature(pressed) !== signature(SAVE)) return;
    event.preventDefault();
    // Нажатие самой кнопки: у клавиши те же условия, включая выключенную на время чтения форму настроек.
    if (!event.repeat && !document.querySelector('dialog[open]')) saveButton?.click();
  }
</script>

<svelte:window onkeydown={saveKey} />

<section aria-label="Сочетания клавиш" class="keybindings">
  <h1>Сочетания клавиш</h1>
  <p>Физическая позиция клавиши одинакова в EN и RU; русская буква — в скобках. На Mac для F6 может требоваться Fn.</p>
  {#if keybindings.error}<p role="alert">{keybindings.error}</p>{/if}
  {#if !keybindings.available}<button onclick={() => keybindings.load()}>Повторить загрузку профиля</button>{/if}
  {#if stale}<p role="alert">Карта изменена другим окном. Черновик сохранён. Отмените правки, чтобы загрузить актуальную.</p>{/if}
  <div class="filters"><input aria-label="Найти действие или сочетание" placeholder="Действие или сочетание" bind:value={query} /><select aria-label="Категория действий" bind:value={category}><option value="">Все категории</option>{#each categories as item}<option>{item}</option>{/each}</select><label><input type="checkbox" bind:checked={changed} /> Изменённые</label></div>
  <div class="rows">{#each rows as command (command.id)}
    <div class="binding-row"><span><b>{command.title}</b><small>{command.category} · {contextTitles[command.context]}{command.future ? ` · ${command.future}` : ''}</small></span><span>{label(bindingFor(command, draft, platform))}</span><div class="buttons"><button onclick={() => { editing = command.id; candidate = null; keybindings.recording = true; }}>Назначить</button><button onclick={() => draft = { ...draft, [command.id]: null }}>Убрать</button><button onclick={() => { const next = { ...draft }; delete next[command.id]; draft = next; }}>По умолчанию</button></div></div>
  {/each}</div>
  {#each unknown as id}<p>Неизвестное действие: {id} — неактивное назначение сохранится.</p>{/each}
  <div class="savebox">
  <div class="messages">
    {#each problems as problem}<p role="alert">{problem}</p>{/each}
    {#if error}<p role="alert">{error}</p>{/if}
  </div>
  <div class="actions"><button onclick={() => resetOpen = true}>Сбросить все</button><button onclick={resetDraft}>Отменить / загрузить актуальные</button><button bind:this={saveButton} title={label(SAVE)} disabled={!dirty || saving || !!problems.length || stale || !keybindings.available || !!keybindings.snapshot.error && recovery === null} onclick={save}>{saving ? 'Сохраняю…' : 'Сохранить сочетания'}</button>{#if edited}<span role="status">Изменения не сохранены</span>{/if}</div>
  </div>
</section>
{#if editing}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <dialog open use:modal aria-label="Запись сочетания" onkeydown={record} oncancel={(e) => { e.preventDefault(); stop(); }}>
    <h2>{catalog.find(c => c.id === editing)?.title}</h2><p>Нажмите сочетание; Escape — отмена.</p><p>{candidate ? label(candidate) : 'Ожидание клавиш'}</p>
    {#if candidateError}<p role="alert">{candidateError}</p>{/if}
    {#each collision as [a, b]}<p role="alert">{a.title} ({contextTitles[a.context]}) ↔ {b.title} ({contextTitles[b.context]})</p>{/each}
    <button data-accept disabled={!candidate || !!candidateError || !!collision.length} onclick={() => accept()}>Принять</button>{#if collision.length}<button disabled={!!candidateError} onclick={() => accept(true)}>Переназначить сюда</button>{/if}<button data-cancel onclick={stop}>Отмена</button>
  </dialog>
{/if}
{#if resetOpen}<dialog open use:modal aria-label="Сброс сочетаний" oncancel={() => resetOpen = false}><p>Сбросить все назначения? Изменится только черновик. Повреждённый файл заменится после сохранения.</p><button onclick={() => { draft = {}; recovery = keybindings.snapshot.recovery; revision = keybindings.snapshot.profile.revision; resetOpen = false; }}>Сбросить</button><button onclick={() => resetOpen = false}>Отмена</button></dialog>{/if}

<script lang="ts" module>
  function modal(node: HTMLDialogElement) { const previous = document.activeElement as HTMLElement | null; node.removeAttribute('open'); node.showModal(); node.querySelector<HTMLElement>('button')?.focus(); return { destroy() { node.close(); if (previous?.isConnected) previous.focus(); } }; }
</script>
<style>
  .keybindings { font-size:var(--fs-sm); container-type:inline-size; min-width:0; } p { color:var(--muted); } [role=alert] { color:var(--bad); } .filters,.actions,.buttons { display:flex; gap:6px; flex-wrap:wrap; align-items:center; } .filters { margin-bottom:12px; } .filters label { display:inline-flex; gap:6px; align-items:center; } .filters input:not([type=checkbox]) { width:26ch; } input,select,button { font:inherit; max-width:100%; min-width:0; box-sizing:border-box; } input:not([type=checkbox]),select,button { padding:5px 9px; border:1px solid var(--line-2); border-radius:var(--r-sm); background:var(--panel-2); color:var(--text); } button:hover:not(:disabled) { border-color:var(--faint); } button:disabled { color:var(--muted); opacity:.5; cursor:default; } .binding-row { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,.7fr) minmax(0,1fr); gap:8px; align-items:center; padding:8px 0; border-bottom:1px solid var(--line); } small { display:block; color:var(--muted); margin-top:4px; } .savebox { position:sticky; bottom:0; background:var(--bg); border-top:1px solid var(--line); margin-top:14px; padding:10px 0; } .messages { max-height:20vh; overflow:auto; } .messages p { margin:0 0 6px; } dialog { position:fixed; margin:auto; max-width:min(500px,90vw); background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:var(--r-md); padding:18px; } dialog::backdrop { background:#0005; } @container(max-width:600px) { .binding-row { grid-template-columns:1fr; } }
</style>
