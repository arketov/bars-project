import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, tick, unmount } from "svelte";
import MissingLinkDialog from "./MissingLinkDialog.svelte";
import { missingLinkPath, followLink } from "./follow-link.svelte";
import { app } from "./app.svelte";
import { buildTree } from "./tree";
import { BarsError } from "./types";
import { viewKey } from "./view-key";
const api = vi.hoisted(() => ({ entryCreateDoc: vi.fn(), call: vi.fn(), inTauri: () => false }));
vi.mock("./api", () => ({...api, joinPath: (a: string,b: string) => `${a}/${b}`}));

describe("переход по ссылке в никуда", () => {
  beforeEach(() => { followLink.pending = null; followLink.error = ""; app.current = "project"; app.docsRoot = "docs"; app.tree = []; app.wtTrees = {}; vi.clearAllMocks(); });
  it("имя рядом с источником; путь — от корня документации; alias и якорь не входят в имя", () => {
    expect(missingLinkPath("docs/a/x.md","docs","Новая тема#часть|текст",true)).toBe("docs/a/Новая тема.md");
    expect(missingLinkPath("docs/a/x.md","docs","b/Новая.md|текст",true)).toBe("docs/b/Новая.md");
    expect(missingLinkPath("x.md",".","Тема",true)).toBe("Тема.md");
    expect(missingLinkPath("docs/a/x.md","docs","../новая%20тема.md#x",false)).toBe("docs/новая тема.md");
  });
  it("выход за корень, абсолютные пути и служебные разделители не допускаются", () => {
    for (const raw of ["../вне", "/tmp/файл", "C:/файл", "a/../../вне", "a//b"]) expect(missingLinkPath("docs/a/x.md","docs",raw,true)).toBeNull();
  });
  it("переход только предлагает создание, запись — после нажатия", async () => {
    const open = vi.spyOn(app,"openDocument").mockResolvedValue(); const tree = vi.spyOn(app,"loadTree").mockResolvedValue();
    await followLink.open("project","docs/a/x.md","Новая",true);
    expect(api.entryCreateDoc).not.toHaveBeenCalled();
    expect(followLink.pending?.path).toBe("docs/a/Новая.md");
    api.entryCreateDoc.mockResolvedValue({status:"ok",path:"docs/a/Новая.md"});
    await followLink.create();
    expect(api.entryCreateDoc).toHaveBeenCalledWith("project","docs/a","Новая.md");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({path:"docs/a/Новая.md",focusEditor:true}));
    open.mockRestore(); tree.mockRestore();
  });
  it("ссылки на Index.md открываются; занятое имя остаётся ошибкой без перезаписи", async () => {
    app.tree = buildTree([{path:"docs/a/Index.md",title:"a",module:"a",chunks:1}],"docs");
    const open = vi.spyOn(app,"openDocument").mockResolvedValue();
    await followLink.open("project","docs/x.md","a/Index",true);
    expect(open).toHaveBeenCalled(); expect(followLink.pending).toBeNull();
    await followLink.open("project","docs/x.md","Нет",true);
    api.entryCreateDoc.mockResolvedValue({status:"error",message:"Уже есть",kind:"exists"});
    await followLink.create();
    expect(followLink.error).toBe("Уже есть"); expect(followLink.pending).not.toBeNull(); open.mockRestore();
  });

  const documents = (...paths: string[]) => buildTree(paths.map(path => ({path,title:path,module:"a",chunks:1})),"docs");

  it("ссылка из документа worktree открывает файл той же копии, в том числе отсутствующий в основном дереве", async () => {
    app.tree = documents("docs/a/y.md");
    app.wtTrees = {"ветка": documents("docs/a/y.md","docs/a/только тут.md")};
    const open = vi.spyOn(app,"openDocument").mockResolvedValue();
    await followLink.open("project","docs/a/x.md","y",true,"ветка");
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({path:"docs/a/y.md",wt:"ветка"}));
    await followLink.open("project","docs/a/x.md","только тут",true,"ветка");
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({path:"docs/a/только тут.md",wt:"ветка"}));
    expect(followLink.pending).toBeNull(); open.mockRestore();
  });
  it("пока дерево worktree не читали, наличие цели проверяется чтением копии, а не основным деревом", async () => {
    app.tree = documents("docs/b/y.md");
    const open = vi.spyOn(app,"openDocument").mockResolvedValue();
    api.call.mockImplementation(async (_method: string, params: {path: string}) => {
      if (params.path !== "./docs/b/y.md") throw new BarsError("нет файла","file_not_found");
      return {title:"y",text:""};
    });
    await followLink.open("project","docs/a/x.md","y",true,"ветка");
    expect(api.call).toHaveBeenCalledWith("read", expect.objectContaining({project:"project",wt:"ветка",path:"./docs/b/y.md"}));
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({path:"docs/b/y.md",wt:"ветка"}));
    open.mockClear(); api.call.mockRejectedValue(new BarsError("нет файла","file_not_found"));
    await followLink.open("project","docs/a/x.md","y",true,"ветка");
    expect(open).not.toHaveBeenCalled();
    expect(followLink.pending).toEqual({project:"project",path:"docs/a/y.md",wt:"ветка"});
    open.mockRestore();
  });
  it("отсутствующая цель ссылки из worktree создаётся и открывается в нём", async () => {
    app.wtTrees = {"ветка": []};
    const open = vi.spyOn(app,"openDocument").mockResolvedValue(); const load = vi.spyOn(app,"loadWorktreeTree").mockResolvedValue();
    await followLink.open("project","docs/a/x.md","Новая",true,"ветка");
    api.entryCreateDoc.mockResolvedValue({status:"ok",path:"docs/a/Новая.md"});
    await followLink.create();
    expect(api.entryCreateDoc).toHaveBeenCalledWith(viewKey("project","ветка"),"docs/a","Новая.md");
    expect(load).toHaveBeenCalledWith("ветка");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({path:"docs/a/Новая.md",wt:"ветка"}));
    open.mockRestore(); load.mockRestore();
  });

  it("после закрытия диалога фокус возвращается на ссылку, но не отнимается у того, кто забрал его раньше", async () => {
    const show = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype,"showModal");
    Object.defineProperty(HTMLDialogElement.prototype,"showModal", {configurable:true,value:function(this: HTMLDialogElement) { this.setAttribute("open", ""); }});
    const link = document.createElement("button"), other = document.createElement("button"), target = document.createElement("div");
    document.body.append(link, other, target);
    try {
      for (const moved of [false, true]) {
        link.focus();
        followLink.pending = {project:"project",path:"docs/a/Новая.md"};
        const component = mount(MissingLinkDialog,{target});
        flushSync();
        (document.activeElement as HTMLElement).blur();
        if (moved) other.focus();
        followLink.pending = null;
        await unmount(component); await tick();
        expect(document.activeElement).toBe(moved ? other : link);
      }
    } finally { link.remove(); other.remove(); target.remove(); if (show) Object.defineProperty(HTMLDialogElement.prototype,"showModal",show); else Reflect.deleteProperty(HTMLDialogElement.prototype,"showModal"); }
  });

  it("диалог показывает рассчитанный путь, создаёт по кнопке и оставляет отказ видимым", async () => {
    const show = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype,"showModal");
    Object.defineProperty(HTMLDialogElement.prototype,"showModal", {configurable:true,value:function(this: HTMLDialogElement) { this.setAttribute("open", ""); }});
    await followLink.open("project","docs/a/x.md","Новая",true);
    const target = document.createElement("div"); document.body.append(target);
    const component = mount(MissingLinkDialog,{target});
    try {
      flushSync(); await tick();
      expect(target.querySelector("dialog")?.open).toBe(true);
      expect(target.textContent).toContain("docs/a/Новая.md");
      expect(api.entryCreateDoc).not.toHaveBeenCalled();
      // Без класса кнопка остаётся стандартной серой кнопкой браузера и не читается в тёмной теме.
      expect(target.querySelector("footer button")?.classList.contains("ghost")).toBe(true);
      api.entryCreateDoc.mockResolvedValue({status:"error",kind:"exists",message:"Уже есть"});
      target.querySelector<HTMLButtonElement>("button.btn")!.click();
      await tick(); flushSync();
      expect(api.entryCreateDoc).toHaveBeenCalledTimes(1);
      expect(target.querySelector('[role="alert"]')?.textContent).toBe("Уже есть");
    } finally { await unmount(component); target.remove(); if (show) Object.defineProperty(HTMLDialogElement.prototype,"showModal",show); else Reflect.deleteProperty(HTMLDialogElement.prototype,"showModal"); }
  });
});
