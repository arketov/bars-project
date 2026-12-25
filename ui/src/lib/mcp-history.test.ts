import { expect, it } from "vitest";
import { quantity, type Attempt } from "./mcp-history";

const attempt = (count: number | null, unit: string): Attempt => ({
  version: 1, id: 1, generation: 0, epoch: "worker-1", session: "s", tool: "bars_search", project: "p", project_name: null,
  started: 1, finished: 2, duration_ms: 1, outcome: "success", requested: null, applied: null, result: { count, unit },
  error: null, incomplete: [], delivery: "unknown",
});

it.each([
  [1, "fragments", "1 фрагмент"], [2, "fragments", "2 фрагмента"], [11, "fragments", "11 фрагментов"],
  [1, "lines", "1 строка"], [3, "headings", "3 заголовка"], [1, "projects", "1 проект"],
  [2, "graph_items", "2 элемента графа"], [5, "graph_items", "5 элементов графа"], [21, "прочее", "21 элемент"],
])("количество %i (%s) склоняется", (count, unit, text) => {
  expect(quantity(attempt(count, unit))).toBe(text);
});

it("без числа количество неизвестно", () => {
  expect(quantity(attempt(null, "fragments"))).toBe("Количество неизвестно");
});
