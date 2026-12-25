<script lang="ts">
  import { onMount, tick } from "svelte";
  import { app } from "./app.svelte";
  import { destinations, entries, isDirectory, parentNodePath } from "./entries.svelte";

  let dialog = $state<HTMLDialogElement>();
  let field = $state<HTMLInputElement | HTMLSelectElement>();
  const request = $derived(entries.request);
  const node = $derived(request?.node);
  const folder = $derived(node ? isDirectory(node) : false);
  const targets = $derived(request && node ? destinations(app.tree, node) : []);
  let value = $state("");

  const where = $derived(node && node.path !== "." ? `«${node.label}»` : "корне документации");
  const titles = {
    newDoc: () => `Новый документ в ${where}`,
    newDir: () => `Новая папка в ${where}`,
    rename: () => `Переименовать ${folder ? "папку" : "документ"} «${node?.label}»`,
    move: () => `Переместить ${folder ? "папку" : "документ"} «${node?.label}»`,
    trash: () => `Удалить в корзину: ${node?.label}?`,
  } as const;
  /** Путь от корня документации: имён «Index» в проекте много. */
  const location = $derived(node ? node.path.replace(/^\.\//, "") + (folder ? "/" : "") : "");
  const preview = $derived(entries.preview && entries.previewValue === value ? entries.preview : null);
  const submitLabel = { newDoc: "Создать", newDir: "Создать", rename: "Переименовать", move: "Переместить", trash: "Удалить в корзину" } as const;
  const warnsAboutLinks = $derived(!!request && (request.action === "rename" || request.action === "move") && request.docs > 0);
  const plan = $derived(entries.deletePlan);
  const deleting = $derived(request?.action === "trash");
  let cancelButton = $state<HTMLButtonElement>();
  let submitButton = $state<HTMLButtonElement>();
  const unchanged = $derived(
    !!request && ((request.action === "rename" && (value.trim() === "" || value.trim() === request.name)) ||
      ((request.action === "newDoc" || request.action === "newDir") && value.trim() === "") ||
      (request.action === "move" && value === parentNodePath(request.node))),
  );

  onMount(() => {
    if (!request) return;
    value = request.action === "rename" ? request.name : request.action === "move" ? parentNodePath(request.node) : "";
    dialog?.showModal();
    queueMicrotask(() => {
      if (request.action === "trash") cancelButton?.focus();
      else field?.focus();
      if (field instanceof HTMLInputElement && request.action === "rename") field.setSelectionRange(0, request.name.replace(/\.md$/i, "").length);
    });
  });

  /** Запрос выключает кнопки, и фокус теряется: после ответа он ставится на следующий шаг. */
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (unchanged) return;
    const asked = entries.request;
    await entries.submit(value);
    if (!asked || entries.request !== asked) return;
    await tick();
    if (entries.error && field) {
      field.focus();
      if (field instanceof HTMLInputElement) field.select();
    } else (entries.error || entries.report ? cancelButton : submitButton)?.focus();
  }
</script>

{#if request && node}
  <dialog bind:this={dialog} aria-labelledby="entry-title" oncancel={(event) => { event.preventDefault(); entries.cancel(); }}>
    <form onsubmit={submit}>
      <h2 id="entry-title">{titles[request.action]()}</h2>
      {#if request.action === "rename" || request.action === "move" || request.action === "trash"}<p class="hint location">{folder ? "Папка" : "Файл"}: {location}</p>{/if}
      {#if entries.report}
        <p>Перемещение выполнено. Не удалось обновить:</p>
        <ul>{#each entries.report as failure}<li><b>{failure.path}</b>: {failure.reason}</li>{/each}</ul>
      {:else if request.action === "newDoc" || request.action === "newDir" || request.action === "rename"}
        <label>
          {request.action === "newDir" ? "Имя папки" : request.action === "rename" && folder ? "Новое имя папки" : "Имя документа"}
          <input bind:this={field} bind:value autocomplete="off" spellcheck="false" aria-invalid={entries.error ? "true" : undefined} readonly={entries.busy} />
        </label>
        {#if request.action === "newDoc"}<p class="hint">Расширение .md добавится само. В файле будут заголовок и <code>title</code> из имени.</p>{/if}
        {#if request.action === "newDir"}<p class="hint">В папке сразу появится <code>index.md</code>: клик по имени папки открывает его.</p>{/if}
      {:else if request.action === "move"}
        <label>
          Куда перенести
          <select bind:this={field} bind:value disabled={entries.busy}>
            {#each targets as target (target.path)}
              <option value={target.path}>{"  ".repeat(target.depth)}{target.label}</option>
            {/each}
          </select>
        </label>
      {:else}
        {#if folder}<p class="hint">Документов внутри: {plan?.documents ?? request.docs}.</p>{/if}
        {#if entries.deleteState === "loading"}
          <p class="hint" role="status">Считаю входящие ссылки…</p>
        {:else if entries.deleteState === "unchecked" || !plan}
          <p class="hint warn" role="status">Ссылки не проверены: индекс ссылок сейчас недоступен. Удаление возможно, {folder ? "папка" : "файл"} уйдёт в корзину.</p>
        {:else if plan.sources.length === 0}
          <p role="status">Входящих ссылок нет.</p>
        {:else}
          <p role="status"><b>Входящих ссылок: {plan.links}, в документах: {plan.sources.length}.</b> Они станут битыми.</p>
          <details>
            <summary>Показать ссылки</summary>
            <ul class="refs">
              {#each plan.sources as source (source.path)}
                <li><b>{source.title ?? source.path}</b><small>{source.path}</small>{#each source.links as link}<small>строка {link.line}: «{link.text}»</small>{/each}</li>
              {/each}
            </ul>
          </details>
        {/if}
        <p class="hint">{folder ? "Папка попадёт в корзину ОС, её" : "Файл попадёт в корзину ОС, его"} можно восстановить оттуда.</p>
      {/if}
      {#if !entries.report && warnsAboutLinks && !preview}
        <p class="hint warn">{request.action === "rename" ? "Если изменятся ссылки, bars покажет их перед переименованием." : "Перед перемещением bars покажет, какие ссылки изменятся."}</p>
      {/if}
      {#if !entries.report && preview}
        {#if preview.documents.length}
          <p role="status">Документов с правками ссылок: {preview.documents.length}.</p>
          <ul>{#each preview.documents as doc}<li>{doc.path} — ссылок: {doc.edits}</li>{/each}</ul>
        {:else if !preview.warnings.length}
          <p role="status">Ссылки править не нужно.</p>
        {/if}
        {#if preview.warnings.length}<p class="warn" role="status">Ссылки, меняющие адресат из-за нового набора имён:</p><ul>{#each preview.warnings as warning}<li>{warning.path}:{warning.line}</li>{/each}</ul>{/if}
      {/if}
      {#if entries.error}<p role="alert" class="error">{entries.error}</p>{/if}
      <footer>
        <button type="button" class="ghost" bind:this={cancelButton} disabled={entries.busy} onclick={() => entries.cancel()}>{entries.report ? "Закрыть" : "Отмена"}</button>
        {#if !entries.report}<button type="submit" bind:this={submitButton} class="btn" class:danger={request.action === "trash"} disabled={entries.busy || unchanged || (deleting && entries.deleteState === "loading")}>{request.action === "move" && !preview ? "Проверить ссылки" : submitLabel[request.action]}</button>{/if}
      </footer>
    </form>
  </dialog>
{/if}

<style>
  dialog { max-width: 460px; width: calc(100vw - 60px); padding: 24px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); color: var(--text); box-shadow: 0 24px 80px #0005; }
  dialog::backdrop { background: #0006; }
  h2 { margin: 0 0 12px; font-size: var(--fs-lg); overflow-wrap: anywhere; }
  label { display: grid; gap: 6px; font-size: var(--fs-base); color: var(--muted); }
  input, select { font-size: var(--fs-base); padding: 6px 8px; border-radius: var(--r-md); border: 1px solid var(--line-2); background: var(--panel-2); color: var(--text); }
  input:focus, select:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  p { line-height: 1.55; font-size: var(--fs-base); margin: 10px 0 0; }
  .hint { color: var(--muted); font-size: var(--fs-sm); }
  .hint.warn { color: var(--text); }
  .location { margin: -6px 0 12px; overflow-wrap: anywhere; }
  .error { color: var(--bad); }
  ul { font-size: var(--fs-sm); padding-left: 20px; max-height: 220px; overflow: auto; overflow-wrap: anywhere; }
  footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
  .refs { list-style: none; padding-left: 0; }
  .refs li { display: grid; gap: 1px; margin: 6px 0; }
  .refs small { color: var(--muted); font-size: var(--fs-sm); }
  summary { cursor: pointer; font-size: var(--fs-base); margin-top: 6px; }
  .btn.danger { background: var(--bad); color: var(--on-bad); }
</style>
