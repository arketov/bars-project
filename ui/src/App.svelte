<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { app } from "./lib/app.svelte";
  import { documentWindowTarget, inTauri } from "./lib/api";
  import ContextMenu from "./lib/ContextMenu.svelte";
  import ConsentDialog from "./lib/ConsentDialog.svelte";
  import DeleteProjectDialog from "./lib/DeleteProjectDialog.svelte";
  import RenameProjectDialog from "./lib/RenameProjectDialog.svelte";
  import ProjectRootDialog from "./lib/ProjectRootDialog.svelte";
  import EntryDialog from "./lib/EntryDialog.svelte";
  import MissingLinkDialog from "./lib/MissingLinkDialog.svelte";
  import { followLink } from "./lib/follow-link.svelte";
  import { entries } from "./lib/entries.svelte";
  import { keybindings } from "./lib/keybindings.svelte";
  import { theme } from "./lib/theme.svelte";
  import SettingsPage from "./lib/SettingsPage.svelte";
  import DocumentWindow from "./lib/DocumentWindow.svelte";
  import Workspace from "./lib/Workspace.svelte";

  // Отдельное окно документа (Т-40) узнаёт свой документ у процесса; `undefined` — ещё не известно,
  // `null` — главное окно. В браузере окно документа открывается как `?doc=<проект>&path=<путь>` для просмотра.
  let target = $state<{ project: string; path: string } | null | undefined>(undefined);
  if (!inTauri()) target = previewTarget();
  function previewTarget(): { project: string; path: string } | null {
    const query = new URLSearchParams(location.search);
    const project = query.get("project"), path = query.get("doc");
    return project && path ? { project, path } : null;
  }

  onMount(() => {
    theme.start();
    // Трей и второй запуск просят открыть нужный экран.
    const stops: (() => void)[] = [];
    let disposed = false;
    const keep = (stop: () => void) => { if (disposed) stop(); else stops.push(stop); };
    const visibilityReady = inTauri() ? (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const window = getCurrentWindow();
      let version = 0;
      keep(await window.listen<boolean>("bars://window-visibility", ({ payload }) => {
        if (disposed) return;
        version++;
        app.windowVisibility(payload);
      }));
      const before = version;
      const [visible, minimized] = await Promise.all([window.isVisible(), window.isMinimized()]);
      if (!disposed && before === version) app.windowVisibility(visible && !minimized);
    })().catch(error => console.error("Не удалось прочитать видимость окна", error)) : Promise.resolve();
    const start = (found: typeof target) => {
      void visibilityReady.then(() => {
        if (disposed) return;
        target = found;
        if (found === null) app.start();
      });
    };
    if (inTauri()) void documentWindowTarget().then(start).catch(() => start(null));
    else start(target);
    if (inTauri()) {
      void import("@tauri-apps/api/event").then(({ listen }) =>
        listen<{ view: string; project: string | null }>("bars://navigate", async ({ payload }) => {
          // Глобальный `listen` получает и адресованное главному окну: окно документа свой проект не меняет.
          if (target) return;
          if (payload.project) await app.select(payload.project);
          if (payload.view === "settings") app.openSettings();
          else if (payload.view === "indexing") app.openIndexing();
          else if (payload.view === "projects") app.openProjectsMenu();
          else app.openSearch();
        }).then(keep),
      );
      // Ссылка внутри отдельного окна документа открывает целевой документ вкладкой основного окна (Т-40).
      void import("@tauri-apps/api/event").then(({ listen }) =>
        listen<{ project: string; path: string; first_line: number; last_line: number }>("bars://open-document", async ({ payload }) => {
          if (target) return;
          if (app.current !== payload.project) await app.select(payload.project);
          // Уход из проекта отменён пользователем: путь из другого проекта здесь читать нельзя.
          if (app.current !== payload.project) return;
          await app.openDocument({ path: payload.path, title: payload.path.split("/").pop() ?? payload.path, first_line: payload.first_line, last_line: payload.last_line });
        }).then(keep),
      );
    }
    return () => { disposed = true; stops.forEach((stop) => stop()); };
  });
  onDestroy(() => app.stop());

  // Настройки — верхний слой: фокус уходит на активный раздел, а после закрытия возвращается туда, откуда открыли.
  let settingsScreen = $state<HTMLDivElement>();
  let settingsSource: HTMLElement | null = null;
  let settingsShown = false;
  $effect.pre(() => {
    const shown = app.view === "settings";
    if (shown === settingsShown) return;
    settingsShown = shown;
    if (shown) {
      // До обновления DOM: `inert` на рабочей области снимает фокус с кнопки, открывшей настройки.
      settingsSource = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => settingsScreen?.querySelector<HTMLElement>(".nav button.on")?.focus());
    } else {
      const source = settingsSource;
      settingsSource = null;
      void tick().then(() => { if (!document.activeElement || document.activeElement === document.body) source?.focus(); });
    }
  });

  /** Escape закрывает настройки, только если клавишу не занял слой выше: диалог, меню, уведомления, запись, поле ввода. */
  function settingsEscape(event: KeyboardEvent) {
    if (app.view !== "settings" || event.key !== "Escape" || event.defaultPrevented || event.repeat || event.isComposing) return;
    if (keybindings.recording || document.querySelector('dialog[open], [role="menu"], #notifications-panel')) return;
    if (event.target instanceof Element && event.target.closest('input:not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"]')) return;
    // Экраны настроек слушают `window` после этого обработчика: ждём, не заберёт ли клавишу кто-то из них.
    setTimeout(() => { if (!event.defaultPrevented) app.closeSettings(); });
  }
</script>

<svelte:window onkeydown={settingsEscape} />

{#if target === undefined}
  <!-- Окно узнаёт, главное оно или документа: до ответа ничего не рисуется, иначе главное окно мигнёт раскладкой. -->
{:else if target}
  <DocumentWindow project={target.project} path={target.path} />
{:else}
<div class="under-settings" inert={app.view === "settings"}><Workspace /></div>

{#if app.view === "settings"}
  <div class="settings-screen" bind:this={settingsScreen}><SettingsPage /></div>
{/if}

{#if app.consentOpen}<ConsentDialog />{/if}
{#if app.deletingProject}<DeleteProjectDialog />{/if}
{#if app.renamingProject}<RenameProjectDialog />{/if}
{#if app.rootChoice}<ProjectRootDialog />{/if}
{#if entries.request}<EntryDialog />{/if}
{/if}

<ContextMenu />
{#if followLink.pending}<MissingLinkDialog />{/if}

<!-- Живая область стоит постоянно, а сообщение каждый вызов создаётся заново: так повтор виден и с тем же текстом. -->
<div role="status">
  {#key app.toast}
    {#if app.toast}<div class="toast" class:bad={app.toast.bad}>{app.toast.text}</div>{/if}
  {/key}
</div>

<style>
  .under-settings { display: contents; }
  /* Настройки — отдельный экран поверх рабочей области, как раньше; раскладка под ним не трогается. */
  .settings-screen { position: fixed; inset: 0; z-index: 50; background: var(--bg); overflow: auto; }
  .toast { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 9px 16px; border-radius: var(--r-lg); font-size: var(--fs-base); box-shadow: 0 10px 30px rgba(0,0,0,.25); z-index: 80; max-width: 80vw; transition: opacity var(--motion-base) var(--ease-out), transform var(--motion-base) var(--ease-out); }
  .toast.bad { background: var(--bad); color: var(--on-bad); }
  @starting-style {
    .toast { opacity: 0; transform: translate(-50%, 6px); }
  }
</style>
