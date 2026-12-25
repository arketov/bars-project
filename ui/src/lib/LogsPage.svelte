<script lang="ts">
  import { onMount, tick } from "svelte";
  import { app } from "./app.svelte";
  import { commandAdapter } from './command-adapters';
  import { copyText, openPath } from './api';
  import { workerLogs, type LogLevel, type LogSnapshot } from "./api";

  let level = $state<LogLevel>("info");
  let data = $state<LogSnapshot | null>(null);
  // Уровень показанных записей: до ответа и после ошибки он отличается от выбранного.
  let shown = $state<LogLevel>("info");
  let loading = $state(false);
  let error = $state("");
  let request = 0;
  const names: Record<LogLevel, string> = { debug: "Отладка", info: "Информация", warn: "Предупреждение", error: "Ошибка" };

  const options: Record<LogLevel, string> = { debug: "Отладка и выше", info: "Информация и выше", warn: "Предупреждения и ошибки", error: "Только ошибки" };
  // Прежние записи и прежняя ошибка остаются на месте до ответа.
  async function refresh() {
    const id = ++request;
    const wanted = level;
    loading = true;
    try {
      const response = await workerLogs(wanted);
      if (id === request) { data = response; shown = wanted; error = ""; }
    } catch (e) {
      if (id === request) error = e instanceof Error ? e.message : String(e);
    } finally {
      if (id === request) loading = false;
    }
  }

  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  async function copyEntries() {
    try {
      await copyText(data!.entries.map(e => `${e.time} ${e.level} ${e.message}`).join('\n'));
      app.flash("Записи скопированы");
    } catch (e) {
      app.flash(`Не удалось скопировать записи: ${message(e)}`, true);
    }
  }

  async function revealFolder() {
    try {
      await openPath(data!.directory);
    } catch (e) {
      app.flash(`Не удалось открыть папку логов: ${message(e)}`, true);
    }
  }

  // Кнопка выключается на время чтения и теряет фокус: после ответа возвращаем его.
  async function refreshKeepingFocus(button: HTMLElement) {
    await refresh();
    await tick();
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
  }

  function changeLevel(event: Event) {
    level = (event.currentTarget as HTMLSelectElement).value as LogLevel;
    void refresh();
  }

  onMount(() => { void refresh(); return () => { request++; }; });
</script>

<section aria-label="Логи воркера" use:commandAdapter={{
  'logs.refresh': { run: refresh, reason: () => loading ? 'Журнал загружается' : undefined },
  'logs.copy': { run: copyEntries, reason: () => !data ? 'Журнал ещё не прочитан' : data.entries.length ? undefined : 'Записей нет' },
  'logs.reveal': { run: revealFolder, reason: () => data ? undefined : 'Папка журнала ещё неизвестна' }
}}>
  <h1>Логи</h1>
  <p class="lead">События воркера. Последние 500 записей выбранного уровня, новые сверху.</p>
  <p class="path">{data?.directory ?? "~/.bars/logs"} · текущий файл и 3 архива по 2 МиБ</p>
  <div class="controls">
    <label>Уровень
      <select value={level} onchange={changeLevel}>
        {#each Object.entries(options) as [key, title] (key)}<option value={key}>{title}</option>{/each}
      </select>
    </label>
    <button class="ghost" onclick={(event) => void refreshKeepingFocus(event.currentTarget)} disabled={loading}>Обновить</button>
    <button class="ghost" onclick={() => void copyEntries()} disabled={!data?.entries.length}>Скопировать записи</button>
    <button class="ghost" onclick={() => void revealFolder()} disabled={!data}>Открыть папку логов</button>
  </div>
  <p role="status" class="state">{loading ? "Чтение журнала…" : ""}</p>
  {#if error}<p role="alert" class="bad">{error}{!data ? "" : shown === level ? " Показаны прежние записи." : ` Показаны прежние записи уровня «${options[shown]}».`}</p>{/if}
  {#if data}
    {#if data.write_error}<p role="alert" class="bad">Последняя запись журнала не удалась. Проверьте свободное место и доступ к папке логов.</p>{/if}
    {#if data.skipped}<p role="status">Пропущено повреждённых записей: {data.skipped}.</p>{/if}
    {#if !data.entries.length}
      <p role="status">{!data.total ? "Журнал пока пуст." : shown === level ? "Нет записей выбранного уровня." : `Нет записей уровня «${options[shown]}».`}</p>
    {:else}
      <ol aria-label="Записи журнала" aria-busy={loading}>
        {#each data.entries as entry}
          <li class:warning={entry.level === "warn"} class:failure={entry.level === "error"} data-menu-kind="row" data-menu-row="log">
            <div class="meta"><time datetime={entry.time}>{new Date(entry.time).toLocaleString("ru-RU")}</time> · <b>{names[entry.level]}</b> · PID {entry.pid}</div>
            <div class="target">{entry.target}</div>
            <p class="message">{entry.message}</p>
          </li>
        {/each}
      </ol>
    {/if}
  {/if}
</section>

<style>
  h1 { font-size: var(--fs-2xl); margin: 0 0 4px; }
  .lead, .path, .meta, .target { color: var(--muted); }
  .lead { margin: 0 0 12px; }
  .path { font: var(--fs-sm) var(--mono); overflow-wrap: anywhere; }
  .controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin: 18px 0 4px; }
  .state { min-height: 1.5em; line-height: 1.5; margin: 0 0 8px; }
  label { display: flex; flex-direction: column; gap: 5px; font-size: var(--fs-sm); }
  select { padding: 8px; border: 1px solid var(--line); border-radius: var(--r-md); background: var(--panel); color: var(--text); }
  ol { list-style: none; padding: 0; }
  li { background: var(--panel); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 14px 16px; margin: 10px 0; }
  li.warning { border-left: 4px solid var(--mid); }
  li.failure { border-left: 4px solid var(--bad); }
  .meta { font-size: var(--fs-sm); }
  .target { font: var(--fs-xs) var(--mono); margin-top: 5px; overflow-wrap: anywhere; }
  .message { white-space: pre-wrap; overflow-wrap: anywhere; font: var(--fs-sm)/1.6 var(--mono); margin: 10px 0 0; }
  .bad { color: var(--bad); }
</style>
