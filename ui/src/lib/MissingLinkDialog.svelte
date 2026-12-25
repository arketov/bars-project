<script lang="ts">
  import { onMount } from "svelte";
  import { followLink } from "./follow-link.svelte";
  let dialog: HTMLDialogElement;
  onMount(() => {
    const element = dialog;
    const previous = document.activeElement as HTMLElement | null;
    element.showModal();
    // Диалог убирается из DOM без close(): фокус возвращается на открывшую ссылку вручную. Если его уже забрал
    // открывшийся документ или пользователь, не отнимаем.
    return () => {
      element.close?.();
      queueMicrotask(() => {
        const active = document.activeElement;
        if (previous?.isConnected && (!active || active === document.body || element.contains(active))) previous.focus();
      });
    };
  });
</script>
<dialog bind:this={dialog} aria-label="Создать документ по ссылке" oncancel={(e) => { e.preventDefault(); if (!followLink.busy) followLink.pending = null; }}>
  <h2>Документа пока нет</h2>
  <p>{followLink.pending?.path}</p>
  {#if followLink.pending?.wt}<p>Документ появится в worktree «{followLink.pending.wt}».</p>{/if}
  <p>Создать документ по этому пути? Папка должна существовать.</p>
  {#if followLink.error}<p role="alert">{followLink.error}</p>{/if}
  <footer><button class="ghost" disabled={followLink.busy} onclick={() => followLink.pending = null}>Отмена</button><button class="btn" disabled={followLink.busy} onclick={() => void followLink.create()}>Создать документ</button></footer>
</dialog>
<style>
  dialog { width: min(440px, calc(100vw - 60px)); border: 1px solid var(--line); border-radius: var(--radius); padding: 24px; background: var(--panel); color: var(--text); }
  dialog::backdrop { background: #0006; }
  h2 { font-size: var(--fs-lg); margin: 0 0 12px; }
  p { font-size: var(--fs-base); overflow-wrap: anywhere; }
  [role="alert"] { color: var(--bad); }
  footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
</style>
