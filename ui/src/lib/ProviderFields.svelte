<script lang="ts">
  import { app } from "./app.svelte";
  import { DEFAULT_KEY_NAMES, settings } from "./settings.svelte";
  import type { EmbedDoc, RerankDoc } from "./types";

  // Поля внешнего провайдера и локального адреса (settings-window.md, «Вкладка Модели»).
  // Ключ уходит в хранилище ОС; в поле виден только запрос на ввод и имя записи.
  let { cfg = $bindable(), kind }: { cfg: EmbedDoc | RerankDoc; kind: "embed" | "rerank" } = $props();
  const uid = $props.id();

  let editing = $state(false);
  let secret = $state("");
  const name = $derived(cfg.api_key_name ?? "");
  const present = $derived(!!name && settings.secrets[name] === true);
  const errors = $derived(settings.errors);

  async function saveKey() {
    const target = name || DEFAULT_KEY_NAMES[kind];
    if (!secret) return;
    if (await settings.setSecret(target, secret)) {
      cfg.api_key_name = target;
      secret = "";
      editing = false;
      app.flash("Ключ сохранён в хранилище ОС");
    }
  }
</script>

<div class="field">
  <div class="lbl"><label for={`${uid}-${kind}-base-url`}><b>Адрес API</b></label><small>{cfg.source === "tei" ? "Корень сервера TEI, без /embed, /rerank и /v1" : cfg.source === "ollama" ? "Корень сервера Ollama, без /api и /v1" : cfg.source === "remote" ? "OpenAI-совместимый endpoint" : "Локальный OpenAI-совместимый сервер"}</small></div>
  <div>
    <input id={`${uid}-${kind}-base-url`} class="inp mono" placeholder={cfg.source === "ollama" ? "http://127.0.0.1:11434" : cfg.source === "lmstudio" ? "http://127.0.0.1:1234" : "https://api.example.com/v1"} bind:value={cfg.base_url} />
    {#if errors[`${kind}.base_url`]}<small class="err">{errors[`${kind}.base_url`]}</small>{/if}
  </div>
</div>
{#if kind === "rerank" && (cfg.source === "ollama" || cfg.source === "lmstudio")}
  <p>Выберите установленную генеративную Qwen3-Reranker и её точное имя на сервере. bars оценивает yes/no; модель только для rank-pooling не подходит. GPU и выгрузкой управляет сервер.</p>
  {#if cfg.source === "lmstudio"}<p>Для Qwen3-Reranker настройте шаблон сервера с пустым блоком think перед ответом; отключите штраф повторов. Сервер может менять шаблон и обрезать контекст: проверяйте его журнал.</p>{/if}
{:else if cfg.source === "ollama"}
  <p>Модель должна быть установлена в Ollama. Видеокартой и выгрузкой управляет Ollama; rerank выберите отдельно. После замены весов под прежним именем нужна полная переиндексация.</p>
{/if}
{#if cfg.source === "tei"}
  <p>Запустите отдельный сервер Text Embeddings Inference для каждой модели. Имя должно совпадать с загруженной моделью; bars не переключает её на сервере. Видеокартой управляет TEI. Длинный вход отклоняется без обрезания. После замены весов нужна полная переиндексация.</p>
{/if}
{#if kind === "embed" && cfg.source === "lmstudio"}
  <p>LM Studio может обрезать длинный вход без ошибки. Размер чанка в bars задаётся в символах, контекст модели — в токенах; это разные величины. Уменьшайте чанки и проверяйте предупреждения сервера о длине входа. bars не может гарантировать отсутствие усечения на этом API.</p>
  <p>Запустите сервер LM Studio и укажите идентификатор embedding-модели из него (например, text-embedding-qwen3-embedding-0.6b). GPU, контекстом и выгрузкой управляет LM Studio. Штатного API rerank нет — выберите его отдельно. Для Qwen3 сохраняйте имя семейства в идентификаторе. После замены весов под прежним именем нужна полная переиндексация.</p>
{/if}
<div class="field">
  <div class="lbl"><label for={`${uid}-${kind}-model`}><b>Модель</b></label></div>
  <div>
    <input id={`${uid}-${kind}-model`} class="inp mono" bind:value={cfg.model} />
    {#if errors[`${kind}.model`]}<small class="err">{errors[`${kind}.model`]}</small>{/if}
  </div>
  <!-- Меняется по мере ввода имени: отдельной строкой сетки под полем, чтобы поле и подпись не двигались. -->
  {#if kind === "rerank" && (cfg.source === "ollama" || cfg.source === "lmstudio") && !cfg.model.toLowerCase().includes("qwen3-reranker")}
    <p class="err unverified">Качество не проверено: основная модель — Qwen3-Reranker. Оценки других моделей могут быть почти бинарными.</p>
  {/if}
</div>
{#if cfg.source === "remote" || cfg.source === "tei" || cfg.source === "lmstudio"}
  <div class="field">
    <div class="lbl">
      <b>Ключ</b>
      <small>
        {#if name}Хранилище ОС, запись <code>bars/{name}</code> — {present ? "ключ задан" : "ключа в хранилище нет"}{:else}Хранится в хранилище ОС, в файле настроек остаётся только имя записи{/if}
      </small>
    </div>
    <button class="ghost" onclick={() => (editing = !editing)}>{present ? "Заменить ключ…" : "Задать ключ…"}</button>
  </div>
  {#if editing}
    <form class="keyrow" onsubmit={(event) => { event.preventDefault(); void saveKey(); }}>
      <input class="inp mono" type="password" autocomplete="off" aria-label="Ключ" placeholder="Вставьте ключ" bind:value={secret} />
      <button class="btn" type="submit" disabled={!secret}>Сохранить ключ</button>
      <button class="ghost" type="button" onclick={() => { editing = false; secret = ""; }}>Отмена</button>
    </form>
  {/if}
  <div class="field">
    <div class="lbl"><label for={`${uid}-${kind}-key-env`}><b>Переменная окружения</b></label><small>Если задана — используется вместо ключа</small></div>
    <div>
      <input id={`${uid}-${kind}-key-env`} class="inp mono" placeholder="OPENROUTER_API_KEY" bind:value={cfg.api_key_env} />
      {#if errors[`${kind}.key`]}<small class="err">{errors[`${kind}.key`]}</small>{/if}
    </div>
  </div>
{/if}

<style>
  .field { display: grid; grid-template-columns: 1fr 260px; gap: 16px; align-items: center; padding: 9px 0; }
  .field + .field, .keyrow + .field { border-top: 1px dashed var(--line); }
  .lbl b { display: block; font-weight: 600; font-size: var(--fs-base); }
  .lbl small { display: block; color: var(--muted); font-size: var(--fs-sm); }
  .lbl code { font: var(--fs-sm) var(--mono); color: var(--faint); }
  .keyrow { display: flex; gap: 8px; padding: 4px 0 10px; }
  .err { display: block; color: var(--bad); font-size: var(--fs-sm); margin-top: 3px; }
  .unverified { grid-column: 1 / -1; margin: 0; }
</style>
