<script lang="ts">
  // Отдельное окно документа (Т-40): один документ с редактором, общий воркер, без дерева, поиска и вкладок.
  // Закрытие окна сначала записывает правки (НФТ-5); при неудаче решает пользователь тем же диалогом.
  import { onMount } from "svelte";
  import { app } from "./app.svelte";
  import { documentWindowClose, inTauri } from "./api";
  import { adapterFor } from "./command-adapters";
  import { keybindings } from "./keybindings.svelte";
  import UnsavedDialog from "./UnsavedDialog.svelte";
  import WorkspaceDocument from "./WorkspaceDocument.svelte";
  import { confirmClose, startFlushListener } from "./unsaved.svelte";
  import { moved, movedPath } from "./moved.svelte";
  let { project, path }: { project: string; path: string } = $props();
  let main = $state<HTMLElement>();
  const title = $derived(path.split("/").pop() ?? path);
  $effect(() => { document.title = `${title} — bars`; });
  onMount(() => {
    let disposed = false;
    const stops: (() => void)[] = [];
    stops.push(moved.subscribe(event => { if (event.project === project) path = movedPath(path, event.from, event.to); }));
    const keep = (stop: () => void) => { if (disposed) stop(); else stops.push(stop); };
    void app.bindDocumentWindow(project);
    void startFlushListener().then(keep).catch((error) => app.flash(String(error), true));
    void keybindings.start().then(keep).catch((error) => { keybindings.error = String(error); });
    if (inTauri()) {
      // Глобальный `listen` получает и события, адресованные другим окнам: просьбу закрыться слушает только своё окно.
      void import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) =>
        getCurrentWebviewWindow().listen("bars://document-close-request", async () => {
          if (await confirmClose(project, path)) await documentWindowClose();
        }).then(keep)).catch((error) => app.flash(String(error), true));
    }
    // «Закрыть вкладку» удалённого документа закрывает окно документа.
    const closeDeleted = () => void documentWindowClose();
    main?.addEventListener("bars:close-document", closeDeleted);
    return () => { disposed = true; stops.forEach((stop) => stop()); main?.removeEventListener("bars:close-document", closeDeleted); };
  });

  /** Сочетания `editor.*`: в главном окне их ведёт маршрут рабочей области, здесь его нет. `document.*` выполняет сам документ. */
  function editorKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat || event.isComposing || keybindings.recording || document.querySelector('dialog[open], [role="menu"]')) return;
    const id = keybindings.match(event)?.id;
    if (!id?.startsWith("editor.")) return;
    const adapter = adapterFor(id, document.activeElement as HTMLElement | null);
    if (!adapter || adapter.reason()) return;
    event.preventDefault();
    void adapter.run();
  }
</script>

<svelte:window onkeydown={editorKey} />

<main class="document-window" aria-label={title} bind:this={main}>
  <WorkspaceDocument {project} hit={{ path, title, first_line: 0, last_line: 0 }} />
</main>
<UnsavedDialog />

<style>
  .document-window { position: fixed; inset: 0; display: flex; flex-direction: column; background: var(--panel); }
  .document-window > :global(section) { flex: 1; min-height: 0; }
</style>
