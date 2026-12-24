import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import Workspace from './Workspace.svelte';
import ContextMenu from './ContextMenu.svelte';
import { app } from './app.svelte';
import { buildTree } from './tree';
import { entries } from './entries.svelte';
import { keybindings } from './keybindings.svelte';
import { call } from './api';
import { treeState } from './tree-state.svelte';

vi.mock('./api', async original => ({...await original<typeof import('./api')>(), call:vi.fn()}));
const mounted: ReturnType<typeof mount>[] = [];
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flushSync(); };
const send = (code:string) => window.dispatchEvent(new KeyboardEvent('keydown',{key:code,code,bubbles:true,cancelable:true}));
beforeEach(async () => {
  localStorage.clear(); keybindings.active = {}; keybindings.recording = false;
  vi.mocked(call).mockImplementation(() => new Promise(() => {}));
  app.current='C:/дерево'; app.docsRoot='docs'; app.projects=[{path:app.current,name:'Дерево',docs_root:'docs',state:'ready',modules:[]}];
  app.tree=buildTree([{path:'docs/Тема.md',module:'.',title:'Тема',chunks:1}], 'docs');
  app.workerDown=null; app.viewer=null; app.consentOpen=false; app.deletingProject=null; app.view='main';
  mounted.push(mount(Workspace,{target:document.body}),mount(ContextMenu,{target:document.body})); flushSync(); await settle();
  document.querySelector<HTMLButtonElement>('.tree .caret')!.click(); flushSync();
});
afterEach(async () => {
  entries.cancel(); for (const component of mounted.splice(0)) await unmount(component);
  treeState.expanded.clear(); app.closeWorktree('quorum'); app.worktrees=[];
  document.body.innerHTML=''; keybindings.active={}; app.current=null; app.projects=[]; app.tree=[]; app.workerDown=null;
  vi.clearAllMocks();
});
it('снятый F2 не перехватывается; новое назначение открывает переименование выбранного файла', async () => {
  const row=document.querySelector<HTMLElement>('[data-menu-kind="file"]')!; row.focus();
  keybindings.active={'target.rename':null}; send('F2'); await settle(); expect(entries.request).toBeNull();
  keybindings.active={'target.rename':{code:'F3',modifiers:[]}};
  send('F2'); await settle(); expect(entries.request).toBeNull();
  send('F3'); await settle(); expect(entries.request).toMatchObject({action:'rename',node:{path:'./Тема.md'}});
});
it('Delete требует узел дерева, открывает подтверждение; в текстовом поле не удаляет файл', async () => {
  const row=document.querySelector<HTMLElement>('[data-menu-kind="file"]')!; row.focus();
  send('Delete'); await settle(); expect(entries.request?.action).toBe('trash');
  entries.cancel(); flushSync();
  const field=document.createElement('input'); document.body.append(field); field.focus();
  send('Delete'); await settle(); expect(entries.request).toBeNull();
});
it('назначенная клавиша выбора программы раскрывает то же подменю', async () => {
  const row=document.querySelector<HTMLElement>('[data-menu-kind="file"]')!; row.focus();
  keybindings.active={'target.openExternal':{code:'F4',modifiers:[]}};
  send('F4'); await settle(); await settle();
  expect(document.querySelector('.sub [role="menuitem"]')?.textContent).toContain('Программа по умолчанию');
  const parent=document.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
  expect(parent.textContent).toContain('F4');
  const oldDialog=document.createElement('dialog'); document.body.append(oldDialog);
  oldDialog.dispatchEvent(new Event('close')); await settle();
  expect(document.querySelector('.sub')).not.toBeNull();
  send('Escape'); await settle(); expect(document.querySelector('.sub')).toBeNull(); expect(document.activeElement).toBe(parent);
});
it('строка файла worktree: ни меню файла основного checkout, ни клавиши Delete', async () => {
  app.worktrees=[{name:'quorum',path:'C:/wt',branch:null,locked:null,delta:{state:'ready',documents:0,pending:0}}];
  app.wtTrees={quorum:buildTree([{path:'docs/Тема.md',module:'.',title:'Тема',chunks:1}], 'docs')};
  flushSync();
  document.querySelector<HTMLButtonElement>('[data-testid="worktree-folder"] .head .caret')!.click(); flushSync();
  const item=document.querySelector<HTMLElement>('[data-testid="worktree-item"]')!;
  item.querySelector<HTMLButtonElement>(':scope > .row .caret')!.click(); await settle();
  item.querySelector<HTMLButtonElement>('.row[data-wt] .caret')!.click(); flushSync();
  const row=item.querySelector<HTMLElement>('.row[data-wt][data-document-path]')!;
  row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:10,clientY:10})); await settle();
  expect(document.querySelector('[role="menuitem"]')).toBeNull();
  row.focus(); send('Delete'); await settle(); expect(entries.request).toBeNull();
  send('F2'); await settle(); expect(entries.request).toBeNull();
});

it('под настройками Ctrl+W не закрывает скрытую вкладку документа', async () => {
  const closeTab = () => window.dispatchEvent(new KeyboardEvent('keydown',{key:'ц',code:'KeyW',ctrlKey:true,bubbles:true,cancelable:true}));
  const tab = () => document.querySelector('[data-workspace-panel="document:docs/Тема.md"]');
  app.viewer={hit:{path:'docs/Тема.md',title:'Тема',first_line:0,last_line:0},title:'Тема',text:'# Тема',missing:false}; flushSync(); await settle();
  app.openSettings(); flushSync(); await settle();
  closeTab(); await settle(); await settle();
  expect(tab()).not.toBeNull();
  app.closeSettings(); flushSync(); await settle();
  closeTab(); await settle(); await settle();
  expect(tab()).toBeNull();
});
