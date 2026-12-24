<script lang="ts">
  import { app } from "./app.svelte";
  import { documents, plural, problemStatus } from "./format";
  import { theme } from "./theme.svelte";
  import Icon from "./Icon.svelte";
  import Notifications from "./Notifications.svelte";
  /** Пауза замораживает всю очередь; у проекта есть задание или документы, которые она держит. */
  const held = $derived(
    !app.workerDown && !!app.project && !!app.activity?.paused &&
      (app.activity.running?.project === app.project.path || app.waitingOf(app.project.path) > 0 ||
        app.activity.queue.some((job) => job.project === app.project?.path)),
  );
  /** Строка состояния: заголовок и вторая строка (время обновления, ход). */
  function statusText(): [string, string] {
    const status = app.status;
    const running = app.activity?.running;
    // Без связи последний снимок не подтверждает ни «актуален», ни идущую индексацию.
    if (app.workerDown) return ["Нет связи с воркером", app.project ? "данные могли устареть" : ""];
    // До первого списка проектов «Нет проектов» было бы неправдой.
    if (!app.project) return [app.projectsLoaded ? "Нет проектов" : "Загрузка…", ""];
    if (running && running.project === app.project.path) {
      const percent = app.progressOf(app.project.path);
      return [held ? "Индексация на паузе" : "Индексация", percent === null ? "обход папки" : `проект ${percent} %`];
    }
    if (app.project.state === "unavailable") return ["Папка проекта не найдена", ""];
    if (app.project.state === "reindex_required") return ["Нужна переиндексация", ""];
    const waiting = app.waitingOf(app.project.path);
    if (held) return ["Индексация на паузе", waiting > 0 ? `${plural(waiting, ["ждёт", "ждут", "ждут"])} ${documents(waiting)}` : ""];
    if (waiting > 0) return [`${plural(waiting, ["Ждёт", "Ждут", "Ждут"])} ${documents(waiting)}`, "поиск работает по готовому"];
    const problem = app.activity?.problems.find(p => p.project === app.project?.path);
    if (problem) return [problemStatus(problem), "Нажмите, чтобы посмотреть"];
    if (status?.updated_at) {
      const time = new Date(status.updated_at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
      return ["Индекс актуален", `обновлён ${time}`];
    }
    return ["Индекс актуален", ""];
  }

  const status = $derived(statusText());

  const statusDot = $derived(
    app.workerDown || !app.project
      ? "off"
      : app.project.state === "reindex_required"
        ? "warn"
        : app.project.state === "unavailable"
          ? "off"
          : held || app.progressOf(app.project.path) !== null || app.waitingOf(app.project.path) > 0
            ? "busy"
            : (app.activity?.problems.some((p) => p.project === app.project?.path) ?? false)
              ? "warn"
              : "ok",
  );
</script>
  {#snippet summary()}
    <span class="dot {statusDot}" class:still={held}></span>
    <span class="text">
      <span class="line1">{status[0]}</span>
      {#if status[1]}<span class="line2">{status[1]}</span>{/if}
    </span>
  {/snippet}
  <div class="statusbar">
    {#if app.project}
      <button class="status" title="Открыть ход индексации" onclick={() => app.openIndexing()}>{@render summary()}</button>
    {:else}
      <div class="status">{@render summary()}</div>
    {/if}
    <div class="tools">
      <Notifications />
      <button class="iconbtn" title="Светлая / тёмная тема" onclick={() => theme.toggle()}>
        <Icon name="moon" size={14} width={2} />
      </button>
      <button class="iconbtn" title="Настройки" onclick={() => app.openSettings()}>
        <Icon name="gear" size={14} width={2} />
      </button>
    </div>
  </div>
<style>
  .statusbar { height: 38px; display: flex; align-items: center; justify-content: space-between; gap: 5px; padding: 3px 7px; border-top: 1px solid var(--line); background: var(--panel); }
  .status { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--fs-xs); }
  button.status { border: 0; background: none; padding: 1px 3px; border-radius: var(--r-xs); color: inherit; text-align: left; }
  button.status:hover { background: var(--panel-2); }
  .text { display: flex; flex-direction: column; min-width: 0; line-height: 1.2; }
  .line1, .line2 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .line2 { font-size: var(--fs-xs); color: var(--muted); }
  .tools { display: flex; gap: 1px; flex: none; }
  .dot.still { animation: none; }
  .iconbtn { display: grid; place-items: center; padding: 3px; border: 0; border-radius: var(--r-xs); background: none; color: var(--muted); }
  .iconbtn:hover { background: var(--panel-2); color: var(--text); } .tools :global(.bell) { padding: 3px; }
</style>