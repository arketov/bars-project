import { describe, expect, it } from "vitest";
import {
  decimal,
  documents,
  duration,
  fit,
  humanName,
  moduleLabel,
  ofDocuments,
  percentOf,
  plural,
  remainingSeconds,
  singleLine,
  sourceName,
  stateDot,
  problemStatus,
} from "./format";

describe("format", () => {
  it("does not label partial or aborted indexing as current", () => {
    const problem = {project:"p", name:"p", files:[], last_error:null, rebuild_not_applied:false};
    expect(problemStatus(problem)).toBe("Индекс обновлён с ошибками в документах");
    expect(problemStatus({...problem, last_error:"failed"})).toBe("Проверка индекса остановлена");
    expect(problemStatus({...problem, rebuild_not_applied:true})).toBe("Полная переиндексация не применена");
  });
  it("источники моделей Ollama, LM Studio и TEI названы", () => {
    expect(sourceName("ollama:bge-m3")).toBe("Ollama");
    expect(sourceName("lmstudio:bge-m3")).toBe("LM Studio");
    expect(sourceName("tei:bge-m3")).toBe("TEI");
  });
  it("имена для людей", () => {
    expect(humanName("hybrid-search.md")).toBe("Hybrid search");
    expect(humanName("agent-tools")).toBe("Agent tools");
    expect(humanName("(корень)")).toBe("(корень)");
    expect(moduleLabel(".")).toBe("(корень)");
  });

  it("косинус сохраняет реальное значение без обещания правильности", () => {
    const bars = [0.63, 0.60, 0.62].map(score => fit(score, "cosine"));
    expect(bars.map(bar => bar.percent)).toEqual([63, 60, 62]);
    for (const bar of bars) {
      expect(bar.cls).toBe("f-cosine");
      expect(bar.label).toBe("Оценка по близости");
      expect(bar.explanation).toContain("близость может возрастать вниз по списку");
    }
  });

  it("вид оценки меняется при возврате без rerank", () => {
    expect(fit(0.87, "rerank")).toMatchObject({ cls: "f-good", label: "Оценка модели", percent: 87 });
    expect(fit(0.6, "rerank").cls).toBe("f-mid");
    expect(fit(0.18, "rerank").cls).toBe("f-low");
    expect(fit(0.18, "cosine").label).toBe("Оценка по близости");
    expect(fit(0.18, "rerank").explanation).toContain("а не вероятность правильного ответа");
    expect(fit(1.4, "cosine").percent).toBe(100);
    expect(fit(-0.2, "cosine").percent).toBe(0);
  });

  it("склонения и числа", () => {
    expect(plural(1, ["документ", "документа", "документов"])).toBe("документ");
    expect(plural(3, ["документ", "документа", "документов"])).toBe("документа");
    expect(plural(11, ["документ", "документа", "документов"])).toBe("документов");
    expect(plural(21, ["документ", "документа", "документов"])).toBe("документ");
    expect(documents(214)).toBe("214 документов");
    expect([1, 3, 11, 21].map(ofDocuments)).toEqual(["1 документа", "3 документов", "11 документов", "21 документа"]);
    expect(decimal(0.3)).toBe("0,30");
  });

  it("время и прогресс", () => {
    expect(duration(30)).toBe("меньше минуты");
    expect(duration(600)).toBe("10 мин");
    expect(duration(4800)).toBe("1 ч 20 мин");
    expect(duration(Number.NaN)).toBe("—");
    expect(remainingSeconds(0, 10, 5)).toBeNull();
    expect(remainingSeconds(10, 10, 5)).toBeNull();
    expect(remainingSeconds(25, 100, 50)).toBe(150);
    expect(percentOf(1, 0)).toBe(0);
    expect(percentOf(42, 100)).toBe(42);
  });

  it("точка проекта", () => {
    expect(stateDot("ready", 214, null, 0)).toEqual({ cls: "ok", text: "актуален · 214 документов" });
    expect(stateDot("indexing", 0, 42, 118).text).toBe("индексация · 42 % · ждут 118");
    expect(stateDot("indexing", 0, null, 0).text).toBe("индексация · ждёт");
    expect(stateDot("reindex_required", 0, null, 0).cls).toBe("warn");
    expect(stateDot("unavailable", 0, null, 0).cls).toBe("off");
  });
});

describe("singleLine", () => {
  it("заменяет переносы пробелами", () => {
    expect(singleLine("как\nсчитается\r\n порог")).toBe("как считается порог");
  });
  it("не трогает однострочный текст", () => {
    expect(singleLine("порог  релевантности")).toBe("порог  релевантности");
  });
});
