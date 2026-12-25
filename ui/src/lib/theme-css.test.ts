import { expect, it } from "vitest";
import theme from "../theme.css?inline";
import { renderChunk } from "./markdown";

it("список задач: обе формы marked, на которые опирается theme.css", () => {
  for (const [markdown, selector] of [["- [ ] а\n- [x] б", "ul > li > input"], ["- [ ] а\n\n- [x] б", "ul > li > p:first-child > input"]]) {
    const box = document.createElement("div");
    box.innerHTML = renderChunk(markdown);
    expect(box.querySelectorAll(`${selector}[type="checkbox"]:disabled`)).toHaveLength(2);
  }
  expect(theme).toContain("li > p > input[type=checkbox]:disabled");
  expect(theme).toContain("ul > li:has(> input[type=checkbox]:disabled)");
});

it("тема: color-scheme у обеих схем и цвет подсказок полей", () => {
  expect(theme).toMatch(/\[data-mode="light"\] \{[^}]*color-scheme: light;/);
  expect(theme).toMatch(/\[data-mode="dark"\] \{[^}]*color-scheme: dark;/);
  expect(theme).toContain("::placeholder { color: var(--faint); opacity: 1; }");
});
