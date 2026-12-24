import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import ConsentDialog from "./ConsentDialog.svelte";
import { app } from "./app.svelte";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), call: vi.fn(() => new Promise(() => {})) }));
let component: ReturnType<typeof mount> | undefined;
beforeEach(() => { app.projects = []; app.consentOpen = true; });
afterEach(async () => {
  if (component) await unmount(component); component = undefined;
  app.consentOpen = false; app.view = "main"; document.body.replaceChildren();
});

it("открывается модально с фокусом на «Позже»; Escape откладывает и фокус возвращается", async () => {
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  app.view = "settings";
  component = mount(ConsentDialog, { target: document.body }); flushSync();
  const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Согласие на переиндексацию"]')!;
  expect(dialog.open).toBe(true);
  expect(document.activeElement?.textContent).toBe("Позже");
  const cancel = new Event("cancel", { cancelable: true });
  dialog.dispatchEvent(cancel); flushSync();
  expect(cancel.defaultPrevented).toBe(true);
  expect(app.consentOpen).toBe(false); expect(app.view).toBe("main");
  await unmount(component); component = undefined;
  expect(document.activeElement).toBe(opener);
});
