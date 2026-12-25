<script lang="ts">
  import { onMount, tick } from "svelte";
  import { app } from "./app.svelte";
  import { copyText } from "./api";
  import Icon from "./Icon.svelte";
  import Notifications from "./Notifications.svelte";
  import ProviderFields from "./ProviderFields.svelte";
  import DevicePicker from "./DevicePicker.svelte";
  import ScoreInput from "./ScoreInput.svelte";
  import LogsPage from "./LogsPage.svelte";
  import McpStatisticsPage from "./McpStatisticsPage.svelte";
  import KeybindingsPage from "./KeybindingsPage.svelte";
  import { settings } from "./settings.svelte";
  import { plural } from "./format";
  import { clone, MAX_UNLOAD_MINUTES } from "./settings-logic";
  import { theme, type ThemePref } from "./theme.svelte";
  import type { EmbedDoc, InstallClientName, ModelInfo, ModelSourceName, RerankDoc } from "./types";

  let { embedded = false }: { embedded?: boolean } = $props();
  // Настройки бывают открыты и экраном, и вкладкой: id полей у каждого экземпляра свои.
  const uid = $props.id();
  onMount(() => {
    if (!embedded || !settings.draft) void settings.load();
    const leave = () => settings.confirmLeave();
    app.settingsLeave = leave;
    return () => { if (app.settingsLeave === leave) app.settingsLeave = null; };
  });

  const TABS = [
    ["models", "Модели"],
    ["search", "Поиск"],
    ["chunks", "Нарезка"],
    ["indexing", "Индексация"],
    ["clients", "Клиенты"],
    ["system", "Запуск"],
    ["look", "Оформление"],
    ["keybindings", "Сочетания клавиш"],
    ["logs", "Логи"],
    ["mcp-statistics", "Статистика MCP"],
  ] as const;
  const SOURCES: [ModelSourceName, string][] = [
    ["builtin", "Встроенная"],
    ["remote", "Удалённый провайдер"],
    ["local-openai", "Локальный адрес"],
    ["ollama", "Ollama"],
    ["lmstudio", "LM Studio"],
    ["tei", "TEI"],
  ];
  const THEMES: [ThemePref, string][] = [
    ["system", "Как в системе"],
    ["light", "Светлая"],
    ["dark", "Тёмная"],
  ];
  const CLIENT_NAMES: Record<InstallClientName, [string, string]> = {
    "claude-code": ["CC", "Claude Code"],
    codex: ["Cx", "Codex"],
    "kimi-code": ["Ki", "Kimi Code"],
    ouroboros: ["Oo", "Ouroboros"],
    iterion: ["It", "iterion"],
    opencode: ["OC", "OpenCode"],
  };

  const draft = $derived(settings.draft);
  const errors = $derived(settings.errors);
  const hasErrors = $derived(Object.keys(errors).length > 0);
  let localTab = $state("models");
  $effect(() => { const requested = app.settingsTab; if (requested !== "logs" && requested !== "mcp-statistics") localTab = requested; });
  const tab = $derived(embedded ? localTab : app.settingsTab);
  function openTab(id: (typeof TABS)[number][0]) { if (embedded) localTab = id; else app.settingsTab = id; }

  // Полоса сохранения называет раздел с ошибкой: ключ ошибки начинается с имени секции settings.toml.
  const ERROR_TABS: Record<string, (typeof TABS)[number][0]> = { embed: "models", rerank: "models", search: "search", chunking: "chunks", indexing: "indexing" };
  const errorTab = $derived(TABS.find(([id]) => id === ERROR_TABS[Object.keys(errors)[0]?.split(".")[0]]));
  let page = $state<HTMLElement>();
  async function showError() {
    if (!errorTab) return;
    openTab(errorTab[0]);
    await tick();
    const error = page?.querySelector("fieldset small.err");
    // У «Пределов для агента» ошибки стоят отдельным блоком без полей: поле ищется во всей строке по aria-invalid.
    const field = error?.parentElement?.querySelector<HTMLElement>("input, select") ?? error?.closest(".field")?.querySelector<HTMLElement>('[aria-invalid="true"]');
    field?.focus();
  }

  function selectEmbedModel(id: string) {
    if (!draft) return;
    draft.embed.model = id;
    if (id === "BAAI/bge-m3:fp16") draft.embed.accelerator = "auto";
  }

  function setSource(kind: "embed" | "rerank", source: ModelSourceName) {
    if (!draft || !settings.saved) return;
    const cfg: EmbedDoc | RerankDoc = draft[kind];
    if (cfg.source === source) return;
    const saved = settings.saved[kind];
    if (saved.source === source) {
      // Вернулись к сохранённому способу: берём его поля, а не пустые.
      Object.assign(cfg, clone({ source: saved.source, model: saved.model, base_url: saved.base_url, api_key_name: saved.api_key_name, api_key_env: saved.api_key_env }));
      return;
    }
    cfg.source = source;
    if (source === "tei") {
      cfg.base_url = kind === "embed" ? "http://127.0.0.1:8080" : "http://127.0.0.1:8081";
      cfg.model = kind === "embed" ? "BAAI/bge-m3" : "BAAI/bge-reranker-v2-m3";
      cfg.api_key_name = null;
      cfg.api_key_env = null;
      return;
    }
    if (source === "builtin") {
      cfg.model = (kind === "embed" ? settings.models?.embed[0]?.id : settings.models?.rerank[0]?.id) ?? cfg.model;
    } else {
      cfg.model = "";
      if (source === "local-openai" || source === "ollama" || source === "lmstudio") {
        cfg.api_key_name = null;
        cfg.api_key_env = null;
      }
      if (source === "ollama") {
        cfg.base_url = "http://127.0.0.1:11434";
        cfg.model = kind === "embed" ? "qwen3-embedding:0.6b" : "";
      }
      if (source === "lmstudio") {
        cfg.base_url = "http://127.0.0.1:1234";
        cfg.model = "";
      }
    }
  }

  function modelNote(model: ModelInfo): string {
    const parts = [];
    if (model.dim) parts.push(`${model.dim} ${plural(model.dim, ["измерение", "измерения", "измерений"])}`);
    parts.push(model.backend === "onnx" ? "ONNX" : model.backend === "gguf" ? "GGUF Q4_K_M · llama.cpp" : "candle");
    return parts.join(" · ");
  }

  const downloadingText = (model: ModelInfo) => model.download_percent == null ? "скачивается…" : `скачивается… ${model.download_percent} %`;

  const savedModel = $derived(settings.saved?.embed.model);

  async function retryLoad(button: HTMLButtonElement) {
    await settings.load();
    await tick();
    // На время чтения кнопка выключена, а после удачи исчезает вместе с баннером: фокус не оставляем на body.
    if (document.activeElement !== document.body) return;
    (button.isConnected ? button : document.querySelector<HTMLElement>(".nav button.on"))?.focus();
  }

  // «Скачать» сменяется ходом скачивания: фокус заранее уходит на карточку модели, а не на body.
  function download(button: HTMLElement, id: string) {
    button.closest<HTMLElement>(".model")?.focus({ preventScroll: true });
    void settings.download(id);
  }

  async function copy(text: string, what: string) {
    await copyText(text);
    app.flash(`${what} скопировано`);
  }

  function clientBadge(status: { installed: boolean; stale: boolean; needs_hook_approval: boolean }) {
    if (status.stale) return { cls: "warn", text: "пути устарели" };
    if (status.needs_hook_approval) return { cls: "warn", text: "хук ждёт одобрения" };
    if (status.installed) return { cls: "ok", text: "установлено" };
    return { cls: "off", text: "не установлено" };
  }
</script>

<svelte:window onfocus={() => { if (!embedded) void settings.load(); }} />

<div class="app has-savebar" class:embedded>
  <aside>
    <div class="brand">
      <div class="logo">b</div>
      <div><b>bars</b><small>настройки приложения</small></div>
    </div>
    <button class="back" onclick={() => app.openSearch()}><Icon name="back" size={15} />К поиску</button>
    <div class="nav">
      {#each TABS.filter(([id]) => !embedded || (id !== "logs" && id !== "mcp-statistics")) as [id, title] (id)}
        <button class:on={tab === id} onclick={() => openTab(id)}>
          {title}
          {#if id === "clients" && settings.clientsNeedAction > 0}<span class="badge warn">{settings.clientsNeedAction}</span>{/if}
        </button>
      {/each}
    </div>
    <div class="sfoot"><span class="mono file">{settings.file || "~/.bars/settings.toml"}</span><Notifications /></div>
  </aside>

  <main>
    <div class="page" class:analysis={tab === "mcp-statistics"} bind:this={page}>
      {#if settings.loadError}
        <div class="banner bad"><span class="ic"><Icon name="error" size={18} width={2} /></span><div class="bt"><b>Настройки не прочитаны</b><span>{settings.loadError}</span></div><div class="acts"><button class="ghost sm" disabled={settings.loading} onclick={(event) => retryLoad(event.currentTarget)}>Повторить</button></div></div>
      {/if}
      {#each settings.warnings as warning (warning)}
        <div class="note warn"><Icon name="warn" size={16} /><span>{warning}</span></div>
      {/each}

      {#if settings.conflict}
        <div class="note warn" role="alert">
          <div><b>settings.toml изменён вне окна</b>
            {#each settings.conflicts as conflict (conflict.key)}
              <p><code>{conflict.key}</code>: было {JSON.stringify(conflict.base)}, на диске {JSON.stringify(conflict.disk)}, моё {JSON.stringify(conflict.mine)}</p>
            {/each}
            <button class="ghost" disabled={settings.saving || settings.loading} onclick={() => settings.resolveConflict(false)}>Взять с диска</button>
            <button class="btn" disabled={settings.saving || settings.loading} onclick={() => settings.resolveConflict(true)}>Оставить моё</button>
          </div>
        </div>
      {/if}
      <!-- Журнал и статистика не пишут settings.toml: они вне формы и работают, когда настройки не прочитаны. -->
      {#if tab === "mcp-statistics"}
        <McpStatisticsPage />
      {:else if tab === "logs"}
        <LogsPage />
      {:else}
      <fieldset disabled={settings.saving || settings.loading || !!settings.loadError} inert={settings.saving || settings.loading || !!settings.loadError}>

      {#if tab === "keybindings"}
        <KeybindingsPage />
      {:else if draft && tab === "models"}
        <h1>Модели</h1>
        <p class="lead">Чем bars превращает документы и запросы в векторы и как переоценивает кандидатов.</p>

        <div class="group">
          <div class="ghead"><div class="grow"><h2>Embed-модель</h2><p>Одна на все проекты. Индекс проекта строится этой моделью.</p></div></div>
          <div class="gbody">
            <div class="seg">
              {#each SOURCES as [id, title] (id)}
                <button class:on={draft.embed.source === id} onclick={() => setSource("embed", id)}>{title}</button>
              {/each}
            </div>
            {#if draft.embed.source === "builtin"}
              {#each settings.models?.embed ?? [] as model (model.id)}
                <div
                  class="model"
                  class:on={draft.embed.model === model.id}
                  role="radio"
                  aria-checked={draft.embed.model === model.id}
                  tabindex="0"
                  onclick={() => selectEmbedModel(model.id)}
                  onkeydown={(event) => {
                    // Клавиша на кнопке «Скачать» внутри карточки модель не выбирает.
                    // Повтор удержанной клавиши приходит сюда после «Скачать»: фокус уже на карточке.
                    if (event.target !== event.currentTarget || event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault();
                    selectEmbedModel(model.id);
                  }}
                >
                  <span class="radio"></span>
                  <span class="mn">
                    <b>{model.id}</b>
                    <small>{modelNote(model)}{model.id === savedModel ? " · в индексах сейчас" : ""}</small>
                    {#each model.warnings as warning (warning)}<small class="warnline">{warning}</small>{/each}
                  </span>
                  {#if model.downloaded}
                    <span class="badge ok">скачана</span>
                  {:else if model.downloading}
                    <span class="badge acc">{downloadingText(model)}</span>
                  {:else}
                    <button class="ghost" onclick={(event) => { event.stopPropagation(); download(event.currentTarget, model.id); }}>Скачать</button>
                  {/if}
                </div>
              {/each}
              <div class="note info"><Icon name="info" size={16} /><span>Модели скачиваются в <span class="mono">{settings.models?.models_dir ?? "~/.bars/models"}</span>. Не скачанная модель скачается и сама при первом использовании.</span></div>
              <!-- Подсказка появляется от выбора карточки, поэтому стоит под списком и карточки не сдвигает. -->
              {#if draft.embed.model === "BAAI/bge-m3" && draft.embed.accelerator === "auto" && settings.models?.runtime?.embed.actual === "directml" && settings.models?.embed.some(model => model.id === "BAAI/bge-m3:fp16")}
                <div class="note info">
                  <Icon name="info" size={16} />
                  <span>Для bge-m3 доступен FP16 с меньшим расходом памяти. Только Windows/DirectML; потребуется переиндексация после вашего согласия.</span>
                  <button class="ghost" onclick={() => selectEmbedModel("BAAI/bge-m3:fp16")}>Выбрать FP16</button>
                </div>
              {/if}
            {:else}
              <ProviderFields bind:cfg={draft.embed} kind="embed" />
            {/if}
            {#if settings.willReindex}
              <div class="note warn">
                <Icon name="warn" size={16} />
                <span>После сохранения проекты, построенные другой моделью, потребуют переиндексации. Она начнётся только после вашего согласия; до него поиск по такому проекту не работает (Т-25).</span>
              </div>
            {/if}
          </div>
        </div>

        <div class="group">
          <div class="ghead">
            <div class="grow"><h2>Rerank</h2><p>Переоценивает кандидатов после слияния. С ним результатов по умолчанию {draft.search.results_reranked}, без него — {draft.search.results}.</p></div>
            <button class="switch" class:on={draft.rerank.enabled} role="switch" aria-checked={draft.rerank.enabled} aria-label="Rerank" onclick={() => (draft.rerank.enabled = !draft.rerank.enabled)}></button>
          </div>
          <div class="gbody" class:dim={!draft.rerank.enabled}>
            <div class="seg">
              {#each SOURCES as [id, title] (id)}
                <button class:on={draft.rerank.source === id} onclick={() => setSource("rerank", id)}>{title}</button>
              {/each}
            </div>
            {#if draft.rerank.source === "builtin"}
              {#each settings.models?.rerank ?? [] as model (model.id)}
                <div class="model on" tabindex="-1">
                  <span class="radio"></span>
                  <span class="mn"><b>{model.id}</b><small>{modelNote(model)} · по умолчанию</small></span>
                  {#if model.downloaded}<span class="badge ok">скачана</span>
                  {:else if model.downloading}<span class="badge acc">{downloadingText(model)}</span>
                  {:else}<button class="ghost" onclick={(event) => download(event.currentTarget, model.id)}>Скачать</button>{/if}
                </div>
              {/each}
              <div class="note info"><Icon name="info" size={16} /><span>Встроенный rerank тратит секунды на запрос; быстрый rerank даёт внешний по API.</span></div>
            {:else}
              <ProviderFields bind:cfg={draft.rerank} kind="rerank" />
              {#if draft.rerank.source === "ollama" || draft.rerank.source === "lmstudio"}
                <div class="field"><div class="lbl"><b>Параллельных запросов</b><small>Одна пара на запрос; общий лимит ожидания — 60 секунд</small></div><div><input class="inp" aria-label="Параллельных запросов rerank" type="number" min="1" max="16" bind:value={draft.rerank.parallel_requests} />{#if errors["rerank.parallel_requests"]}<small class="err">{errors["rerank.parallel_requests"]}</small>{/if}</div></div>
                <div class="field"><div class="lbl"><b>Контекст rerank, токенов</b><small>Должен помещаться в контекст модели на сервере</small></div><div><input class="inp" aria-label="Контекст rerank, токенов" type="number" min="512" max="131072" bind:value={draft.rerank.context_tokens} />{#if errors["rerank.context_tokens"]}<small class="err">{errors["rerank.context_tokens"]}</small>{/if}</div></div>
              {/if}
            {/if}
          </div>
        </div>

        <div class="group">
          <div class="ghead"><h2>Устройства моделей</h2></div>
          <div class="gbody">
            <h3>Embed</h3>
            <DevicePicker bind:value={draft.embed.accelerator} source={draft.embed.source} role="Embed" cpuOnly={settings.models?.embed.find(m => m.id === draft?.embed.model)?.backend === "candle"} gpuOnly={draft.embed.model === "BAAI/bge-m3:fp16"} runtime={settings.models?.runtime?.embed} />
            <h3>Rerank</h3>
            <DevicePicker bind:value={draft.rerank.accelerator} source={draft.rerank.source} role="Rerank" runtime={settings.models?.runtime?.rerank} />
          </div>
        </div>

        <div class="group">
          <div class="ghead"><div class="grow"><h2>Выгрузка из памяти</h2><p>Простаивающая встроенная модель выгружается, следующий запрос загрузит её заново за несколько секунд.</p></div></div>
          <div class="gbody">
            <div class="field"><div class="lbl"><b>Embed, минут простоя</b><small><code>embed.unload_after_minutes</code></small></div><div><input class="inp" type="number" min="0" max={MAX_UNLOAD_MINUTES} aria-label="Embed, минут простоя до выгрузки" bind:value={draft.embed.unload_after_minutes} />{#if errors["embed.unload_after_minutes"]}<small class="err">{errors["embed.unload_after_minutes"]}</small>{/if}</div></div>
            <div class="field"><div class="lbl"><b>Rerank, минут простоя</b><small><code>rerank.unload_after_minutes</code></small></div><div><input class="inp" type="number" min="0" max={MAX_UNLOAD_MINUTES} aria-label="Rerank, минут простоя до выгрузки" bind:value={draft.rerank.unload_after_minutes} />{#if errors["rerank.unload_after_minutes"]}<small class="err">{errors["rerank.unload_after_minutes"]}</small>{/if}</div></div>
            <div class="note info"><Icon name="info" size={16} /><span>0 — не выгружать: первый поиск после перерыва не ждёт загрузки, но модель всё время занимает память.</span></div>
          </div>
        </div>
      {:else if draft && tab === "search"}
        <h1>Поиск</h1>
        <p class="lead">Значения по умолчанию для всех проектов. Проект может переопределить их в <span class="mono">.bars/config.toml</span>, агент — в вызове.</p>

        <div class="group">
          <div class="ghead"><h2>Число результатов</h2></div>
          <div class="gbody">
            <div class="field"><div class="lbl"><label for={`${uid}-results-reranked`}><b>Результатов с реранком</b></label></div><div><input id={`${uid}-results-reranked`} class="inp" type="number" min="1" bind:value={draft.search.results_reranked} />{#if errors["search.results_reranked"]}<small class="err">{errors["search.results_reranked"]}</small>{/if}</div></div>
            <div class="field"><div class="lbl"><label for={`${uid}-results`}><b>Результатов без реранка</b></label></div><div><input id={`${uid}-results`} class="inp" type="number" min="1" bind:value={draft.search.results} />{#if errors["search.results"]}<small class="err">{errors["search.results"]}</small>{/if}</div></div>
            <div class="field"><div class="lbl"><label for={`${uid}-candidates`}><b>Кандидатов от каждого поиска</b></label><small>Полнотекстового и векторного <code>candidates</code></small></div><div><input id={`${uid}-candidates`} class="inp" type="number" min="1" bind:value={draft.search.candidates} />{#if errors["search.candidates"]}<small class="err">{errors["search.candidates"]}</small>{/if}</div></div>
            <div class="field"><div class="lbl"><label for={`${uid}-rerank-candidates`}><b>Кандидатов на реранк</b></label><small>Лучшие после слияния <code>rerank_candidates</code></small></div><div><input id={`${uid}-rerank-candidates`} class="inp" type="number" min="1" bind:value={draft.search.rerank_candidates} />{#if errors["search.rerank_candidates"]}<small class="err">{errors["search.rerank_candidates"]}</small>{/if}</div></div>
            <div class="field">
              <div class="lbl"><b>Пределы для агента</b><small>Больше агент запросить не может <code>max_results · max_candidates · max_rerank_candidates</code></small></div>
              <div class="pair">
                <input class="inp" type="number" min="1" aria-label="max_results" aria-invalid={!!errors["search.max_results"]} bind:value={draft.search.max_results} /> ·
                <input class="inp" type="number" min="1" aria-label="max_candidates" aria-invalid={!!errors["search.max_candidates"]} bind:value={draft.search.max_candidates} /> ·
                <input class="inp" type="number" min="1" aria-label="max_rerank_candidates" aria-invalid={!!errors["search.max_rerank_candidates"]} bind:value={draft.search.max_rerank_candidates} />
              </div>
              <div>{#each ["search.max_results", "search.max_candidates", "search.max_rerank_candidates"] as key (key)}{#if errors[key]}<small class="err">{errors[key]}</small>{/if}{/each}</div>
            </div>
          </div>
        </div>

        <div class="group">
          <div class="ghead"><div class="grow"><h2>Порог релевантности</h2><p>Результаты с оценкой ниже порога не попадают в выдачу — ни окну, ни агенту, ни CLI.</p></div></div>
          <div class="gbody">
            <div class="field"><div class="lbl"><b>Порог</b><small>Один порог на главный сигнал — оценку модели, без неё близость <code>min_score</code></small></div><div><ScoreInput bind:value={draft.search.min_score} label="Порог релевантности" />{#if errors["search.min_score"]}<small class="err">{errors["search.min_score"]}</small>{/if}</div></div>
            <div class="field">
              <div class="lbl"><b>Пределы порога для агента</b><small>Порог агента вне пределов прижимается к границе <code>agent_min_score</code></small></div>
              <div>
                <div class="pair">от <ScoreInput bind:value={draft.search.agent_min_score[0]} slider={false} label="Нижний предел порога агента" /> до <ScoreInput bind:value={draft.search.agent_min_score[1]} slider={false} label="Верхний предел порога агента" /></div>
                {#if errors["search.agent_min_score"]}<small class="err">{errors["search.agent_min_score"]}</small>{/if}
              </div>
            </div>
          </div>
        </div>
      {:else if draft && tab === "chunks"}
        <h1>Нарезка</h1>
        <p class="lead">Документы режутся по заголовкам. Раздел больше предела делится на несколько чанков с той же цепочкой заголовков. Смена нарезки согласия не требует: проекты проверяются заново, векторы неизменившихся чанков берутся из индекса.</p>
        <div class="group">
          <div class="ghead"><h2>Размер чанка</h2></div>
          <div class="gbody">
            <div class="field"><div class="lbl"><label for={`${uid}-min-chars`}><b>Минимум, знаков</b></label><small>Раздел короче склеивается со следующим</small></div><div><input id={`${uid}-min-chars`} class="inp" type="number" min="1" bind:value={draft.chunking.min_chars} />{#if errors["chunking.min_chars"]}<small class="err">{errors["chunking.min_chars"]}</small>{/if}</div></div>
            <div class="field"><div class="lbl"><label for={`${uid}-max-chars`}><b>Максимум, знаков</b></label><small>Раздел длиннее режется на несколько чанков</small></div><div><input id={`${uid}-max-chars`} class="inp" type="number" min="1" bind:value={draft.chunking.max_chars} />{#if errors["chunking.max_chars"]}<small class="err">{errors["chunking.max_chars"]}</small>{/if}</div></div>
          </div>
        </div>
      {:else if draft && tab === "indexing"}
        <h1>Индексация</h1>
        <p class="lead">После правки документа bars ждёт паузу перед обновлением поиска по смыслу. Новая правка запускает ожидание заново.</p>
        <div class="group">
          <div class="ghead"><h2>Пауза после правки</h2></div>
          <div class="gbody">
            <div class="field"><div class="lbl"><label for="edit-pause"><b>Пауза, секунд</b></label><small>0 — без паузы. Новое значение действует для следующих правок; проект может переопределить его в .bars/config.toml.</small></div><div><input id="edit-pause" class="inp" type="number" min="0" max="3600" step="1" bind:value={draft.indexing.edit_pause_seconds} />{#if errors["indexing.edit_pause_seconds"]}<small class="err">{errors["indexing.edit_pause_seconds"]}</small>{/if}</div></div>
          </div>
        </div>
      {:else if tab === "clients"}
        <h1>Клиенты</h1>
        <p class="lead">Установка подключает MCP-сервер <span class="mono">bars</span>; в поддерживающих их клиентах добавляет хук начала сессии и skills. Чужие записи не трогаются, перед правкой файла рядом остаётся копия <span class="mono">.bars-backup</span>.</p>
        <div class="group">
          {#each settings.clients as client (client.client)}
            {@const badge = clientBadge(client)}
            {@const [icon, title] = CLIENT_NAMES[client.client]}
            <div class="client">
              <div class="cicon">{icon}</div>
              <div class="cn">
                <b>{title}</b><span class="badges"><span class="badge {badge.cls}">{badge.text}</span></span>
                <small class="mono">{client.files.join(" · ")}</small>
              </div>
              <div class="acts">
                <button class="ghost" disabled={settings.busy === client.client} onclick={() => settings.install(client.client)}>{client.installed ? "Переустановить" : "Установить"}</button>
                {#if client.installed}<button class="ghost danger" disabled={settings.busy === client.client} onclick={() => settings.uninstall(client.client)}>Удалить</button>{/if}
              </div>
              {#if client.client === "ouroboros"}
                <div class="note"><span>Локальный Ouroboros с обычной папкой ~/Ouroboros/data/: MCP без хука и skills. Проекты добавляются в окне bars или через CLI.</span></div>
              {/if}
              {#if client.client === "iterion"}
                <div class="note"><span>Плагин iterion (~/.iterion/plugins/bars): MCP и skill bars-docs, без хука. Работает только для запусков без песочницы. Проекты добавляются в окне bars или через CLI.</span></div>
              {/if}
              {#if client.client === "opencode"}
                <div class="note"><span>OpenCode: MCP в ~/.config/opencode/opencode.json и skills в ~/.config/opencode/skills/, без хука. Проекты добавляются в окне bars или через CLI.</span></div>
              {/if}
              {#if client.stale}
                <div class="note warn"><Icon name="warn" size={16} /><span>Записи указывают на старое расположение bars (приложение переехало или обновилось). Нажмите «Переустановить».</span></div>
              {:else if client.needs_hook_approval}
                <div class="note warn"><Icon name="warn" size={16} /><span>Codex не запускает новый хук, пока его не одобрить: выполните <span class="mono">/hooks</span> в Codex. MCP уже работает. Одобрен ли хук, bars не видит, поэтому напоминание остаётся.</span></div>
              {/if}
            </div>
          {:else}
            <div class="client"><div class="cn"><small>Состояние клиентов не прочитано.</small></div></div>
          {/each}
          <div class="client">
            <div class="cicon">+</div>
            <div class="cn"><b>Другой MCP-клиент</b><small>Подключается вручную, без хука: проекты регистрируются в окне или через CLI.</small></div>
            <div class="acts"><button class="ghost" disabled={!settings.instruction} onclick={() => copy(settings.instruction?.mcp_config ?? "", "Конфиг")}>Копировать конфиг</button></div>
          </div>
        </div>

        {#if draft}
          <div class="group">
            <div class="ghead">
              <div class="grow"><h2>Графовые инструменты</h2><p>Шесть инструментов GraphRAG (<span class="mono">bars_relations</span>, <span class="mono">bars_paths</span>, <span class="mono">bars_impact</span>, <span class="mono">bars_context</span>, <span class="mono">bars_explore</span>, <span class="mono">bars_graph</span>) по умолчанию скрыты от агентов: их качество ещё не принято, а описания занимают много места в контексте. Поиск с режимами <span class="mono">mix</span> и <span class="mono">graph</span> остаётся. Выбор действует для новых сессий агента: уже запущенные клиенты список не обновляют.</p></div>
              <button class="switch" class:on={draft.mcp.graph_tools} role="switch" aria-checked={draft.mcp.graph_tools} aria-label="Показывать агентам графовые инструменты" onclick={() => (draft.mcp.graph_tools = !draft.mcp.graph_tools)}></button>
            </div>
          </div>
        {/if}

        <div class="group">
          <div class="ghead">
            <div class="grow"><h2>Инструкция для агента</h2><p>Передайте агенту — он подключит bars сам.</p></div>
            <button class="btn" disabled={!settings.instruction} onclick={() => copy(settings.instruction?.text ?? "", "Инструкция")}>Копировать</button>
          </div>
          <div class="gbody"><pre class="instr">{settings.instruction?.text ?? "—"}</pre></div>
        </div>
      {:else if tab === "system"}
        <h1>Запуск</h1>
        <p class="lead">bars живёт в трее и сам поднимается, когда его зовёт агент. Автозапуск нужен, чтобы индекс обновлялся и до первого обращения. Применяется сразу, без «Сохранить».</p>
        <div class="group">
          <div class="gbody">
            {#if settings.autostart?.supported}
              <label class="check">
                <input type="checkbox" checked={settings.autostart.enabled} disabled={settings.busy === "autostart"} onchange={(e) => settings.setAutostart(e.currentTarget.checked)} />
                <span><b>Запускать при входе в систему</b><small>bars стартует свёрнутым в трей, окно не открывается.</small></span>
              </label>
              {#if settings.autostart.stale}
                <div class="note warn"><Icon name="warn" size={16} /><span>Запись автозапуска указывает на другое расположение bars (приложение переехало). При следующем запуске bars исправит её сам.</span></div>
              {/if}
            {:else if settings.autostart}
              <small>Автозапуск на этой системе пока не поддерживается.</small>
            {:else}
              <small>Состояние автозапуска не прочитано.</small>
            {/if}
          </div>
        </div>
      {:else if tab === "look"}
        <h1>Оформление</h1>
        <p class="lead">Тема окна. Применяется сразу, без «Сохранить».</p>
        <div class="group">
          <div class="gbody">
            <div class="themes">
              {#each THEMES as [id, title] (id)}
                <button class="theme" class:on={theme.pref === id} onclick={() => theme.set(id)}>
                  <div class="pv {id === 'system' ? 's' : id === 'light' ? 'l' : 'd'}">
                    {#if id === "system"}<b class="sysbar"></b>{:else}<i></i><i><b></b></i>{/if}
                  </div>
                  {title}
                </button>
              {/each}
            </div>
          </div>
        </div>
      {/if}
      </fieldset>
      {/if}
    </div>
  </main>
</div>

{#if tab !== "look" && tab !== "system" && tab !== "logs"}
  {#if tab !== "keybindings"}<div class="savebar" class:embedded>
    <span class="grow">
      {#if errorTab}<button class="errlink" onclick={showError}>Ошибка на вкладке «{errorTab[1]}» — показать</button>{:else if hasErrors}Есть ошибки в значениях — исправьте их, чтобы сохранить{:else if settings.dirty}Изменения не сохранены{:else if !settings.loadError && settings.file}Настройки сохранены в <span class="mono">{settings.file}</span>{/if}
    </span>
    <button class="ghost" disabled={!settings.dirty || settings.saving || settings.loading} onclick={() => settings.reset()}>Отменить</button>
    <button class="btn" disabled={!settings.dirty || hasErrors || settings.saving || settings.loading || !!settings.loadError} onclick={() => settings.save()}>{settings.saving ? "Сохраняю…" : "Сохранить"}</button>
</div>{/if}
{/if}

{#if settings.leaveOpen}
  <dialog open use:leaveModal aria-label="Несохранённые настройки" oncancel={(event) => { event.preventDefault(); void settings.finishLeave("stay"); }}>
    <h2>Сохранить изменения настроек?</h2>
    <p>Правки ещё не записаны в settings.toml.</p>
    <button class="btn" disabled={settings.saving} onclick={() => settings.finishLeave("save")}>Сохранить</button>
    <button class="ghost" disabled={settings.saving} onclick={() => settings.finishLeave("discard")}>Не сохранять</button>
    <button class="ghost" disabled={settings.saving} onclick={() => settings.finishLeave("stay")}>Остаться</button>
  </dialog>
{/if}

<script lang="ts" module>
  function leaveModal(node: HTMLDialogElement) {
    const back = document.activeElement;
    node.removeAttribute("open"); node.showModal();
    node.querySelector<HTMLButtonElement>("button:last-child")?.focus();
    return {
      destroy() {
        // Диалог убирается из DOM без close(): после «Остаться» фокус возвращается туда, где был.
        queueMicrotask(() => {
          if (document.activeElement === document.body && back instanceof HTMLElement && back.isConnected) back.focus();
        });
      },
    };
  }
</script>

<style>
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  dialog { z-index: 90; background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 20px; }
  dialog::backdrop { background: rgb(0 0 0 / .35); }
  .app.embedded { height: 100%; grid-template-columns: 140px minmax(0, 1fr); padding-bottom: 64px; }
  .embedded .brand { padding: 8px; } .embedded .brand small { display: none; }
  .embedded .page { padding: 12px; } .embedded .nav button { font-size: var(--fs-sm); padding: 5px 8px; }
  .embedded .field { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .embedded .field > div { min-width: 0; } .embedded .seg { display: flex; flex-wrap: wrap; }
  .savebar.embedded { position: absolute; left: 0; right: 0; bottom: 0; padding: 8px 12px; flex-wrap: wrap; font-size: var(--fs-sm); }
  .app { display: grid; grid-template-columns: 300px 1fr; height: 100vh; }
  aside { background: var(--panel); border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
  .brand { padding: 18px 18px 12px; display: flex; align-items: center; gap: 10px; }
  .logo { width: 30px; height: 30px; border-radius: var(--r-md); background: var(--accent); color: var(--on-accent); display: grid; place-items: center; font-weight: 800; font-size: var(--fs-lg); letter-spacing: -.5px; }
  .brand b { font-size: var(--fs-lg); }
  .brand small { display: block; color: var(--muted); font-size: var(--fs-sm); margin-top: -2px; }
  .back { margin: 0 14px 12px; display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: var(--r-md); border: 0; background: none; color: var(--muted); font-weight: 600; font-size: var(--fs-base); }
  .back:hover { background: var(--panel-2); color: var(--text); }
  .nav { flex: 1; padding: 0 8px; }
  .nav button { width: 100%; display: flex; align-items: center; gap: 10px; border: 0; background: none; text-align: left; padding: 9px 12px; border-radius: var(--r-md); color: var(--muted); font-weight: 600; font-size: var(--fs-base); margin-bottom: 2px; }
  .nav button:hover { background: var(--panel-2); color: var(--text); }
  .nav button.on { background: var(--accent-soft); color: var(--accent-text); }
  .nav button .badge { margin-left: auto; }
  .file { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Прокрутка к фокусу не прячет элемент под полосой «Отменить / Сохранить». */
  main { overflow-y: auto; min-height: 0; scroll-padding-bottom: 72px; }
  .page { max-width: 760px; margin: 0 auto; padding: 28px 32px 110px; }
  .page.analysis { max-width: 1400px; }
  .page h1 { font-size: var(--fs-2xl); margin: 0 0 4px; }
  .lead { color: var(--muted); margin: 0 0 20px; }
  .group { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); margin-bottom: 16px; }
  .ghead { padding: 14px 18px 12px; border-bottom: 1px solid var(--line); display: flex; align-items: center; gap: 12px; }
  .ghead h2 { font-size: var(--fs-lg); margin: 0; flex: 1; }
  .ghead p { margin: 2px 0 0; color: var(--muted); font-size: var(--fs-base); font-weight: 400; }
  .grow { flex: 1; }
  .errlink { border: 0; background: none; padding: 0; font: inherit; color: var(--bad); text-decoration: underline; text-align: left; cursor: pointer; }
  .gbody { padding: 14px 18px; }
  .check { display: flex; align-items: flex-start; gap: 12px; cursor: pointer; }
  .check input { margin-top: 3px; width: 16px; height: 16px; accent-color: var(--accent); }
  .check b { display: block; font-size: var(--fs-base); }
  .check small { display: block; color: var(--muted); font-size: var(--fs-sm); margin-top: 2px; }
  .gbody.dim { opacity: .45; }
  .field { display: grid; grid-template-columns: 1fr 260px; gap: 16px; align-items: center; padding: 9px 0; }
  .field + .field { border-top: 1px dashed var(--line); }
  .lbl b { display: block; font-weight: 600; font-size: var(--fs-base); }
  .lbl small { display: block; color: var(--muted); font-size: var(--fs-sm); }
  .lbl code { font: var(--fs-sm) var(--mono); color: var(--faint); }
  .err { display: block; color: var(--bad); font-size: var(--fs-sm); margin-top: 3px; }
  .pair { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: var(--fs-sm); }
  .pair .inp { width: 70px; }
  .seg { display: flex; padding: 3px; background: var(--panel-2); border: 1px solid var(--line); border-radius: var(--r-lg); gap: 2px; margin-bottom: 14px; }
  .seg button { flex: 1; border: 0; background: transparent; padding: 7px 8px; border-radius: var(--r-md); color: var(--muted); font-weight: 600; font-size: var(--fs-base); }
  .seg button.on { background: var(--panel); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,.12); }
  .model { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--r-lg); margin-bottom: 8px; cursor: pointer; transition: border-color var(--motion-base), background-color var(--motion-base); }
  .model:hover { border-color: var(--line-2); }
  .model.on { border-color: var(--accent); background: var(--accent-soft); }
  .radio { width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--line-2); flex: none; display: grid; place-items: center; background: var(--panel); }
  .model.on .radio { border-color: var(--accent); }
  .model.on .radio::after { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
  .mn { flex: 1; min-width: 0; }
  .mn b { display: block; font: 600 var(--fs-base) var(--mono); }
  .mn small { display: block; color: var(--muted); font-size: var(--fs-sm); }
  .mn .warnline { color: var(--mid-text); }
  .switch { width: 36px; height: 20px; border-radius: var(--r-pill); background: var(--line-2); border: 0; position: relative; padding: 0; flex: none; transition: background-color var(--motion-base); }
  .switch::after { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform var(--motion-base) var(--ease-out); box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .switch:not(.on) { box-shadow: inset 0 0 0 1px var(--faint); }
  .switch.on { background: var(--accent); }
  .switch.on::after { transform: translateX(16px); }
  .client { display: grid; grid-template-columns: 40px 1fr auto; gap: 14px; align-items: center; padding: 14px 18px; }
  .client + .client { border-top: 1px solid var(--line); }
  .cicon { width: 40px; height: 40px; border-radius: var(--r-lg); background: var(--panel-2); border: 1px solid var(--line); display: grid; place-items: center; font-weight: 700; color: var(--muted); }
  .cn b { font-size: var(--fs-md); }
  .badges { display: inline-flex; gap: 6px; margin-left: 8px; vertical-align: 1px; }
  .cn small { display: block; color: var(--muted); font-size: var(--fs-sm); margin-top: 2px; word-break: break-all; }
  .acts { display: flex; gap: 8px; }
  .client .note { grid-column: 2 / 4; margin-top: 0; }
  pre.instr { margin: 0; padding: 12px 14px; border-radius: var(--r-lg); background: var(--panel-2); border: 1px solid var(--line); font: var(--fs-sm)/1.55 var(--mono); white-space: pre-wrap; color: var(--text); }
  .savebar { position: fixed; left: 300px; right: 0; bottom: 0; background: var(--panel); border-top: 1px solid var(--line); padding: 10px 32px; display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: var(--fs-base); }
  .themes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  .theme { border: 1.5px solid var(--line); border-radius: var(--radius); padding: 10px; background: none; text-align: left; font-weight: 600; font-size: var(--fs-base); color: var(--text); }
  .theme:hover { border-color: var(--line-2); }
  .theme.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .pv { height: 70px; border-radius: var(--r-md); margin-bottom: 8px; display: grid; grid-template-columns: 30% 1fr; overflow: hidden; border: 1px solid rgba(0,0,0,.08); }
  .pv i { display: block; } .pv i:last-child { display: flex; align-items: flex-end; padding: 6px; }
  .pv b { width: 40%; height: 8px; border-radius: var(--r-xs); background: #d6336c; }
  .pv.l i:first-child { background: #fff; } .pv.l i:last-child { background: #f5f4f6; }
  .pv.d i:first-child { background: #1b181d; } .pv.d i:last-child { background: #131115; } .pv.d b { background: #f0568c; }
  .pv.s { background: linear-gradient(135deg, #f5f4f6 50%, #131115 50%); display: flex; align-items: flex-end; padding: 6px; }
  .sysbar { display: block; width: 40%; height: 8px; border-radius: var(--r-xs); background: #d6336c; }
</style>
