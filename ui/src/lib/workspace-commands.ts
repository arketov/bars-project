import type { DockviewApi, IDockviewPanel } from 'dockview-core';
import { noOtherTabs, noRightTabs, registerTabHost, type TabState } from './workspace-tabs';
import { tick } from 'svelte';
import { app } from './app.svelte';
import { catalog } from './keybindings';
import { keybindings } from './keybindings.svelte';
import { confirmClose } from './unsaved.svelte';
import { adapterFor, type Adapter } from './command-adapters';
import { documentAt, folderAt, inWorktree } from './contextmenu';
import { call, copyText, documentAction, folderAction, folderTarget } from './api';
import { documentTargets } from './link-picker';
import type { SearchOutput } from './types';
import { panelTitles, type PanelKind } from './workspace-layout';
import { isBusy, type AuditKind } from './audits';
import type { Choice, More } from './CommandPalette.svelte';
type Kind = Exclude<PanelKind,'document'>;
/** Команды, чьи обработчики регистрирует сам открытый документ. */
const documentCommands = ['document.find','document.preview','document.outline','document.links','document.save','document.syntaxHelp'];
const panelCommand = (id:string) => id.startsWith('graph.') || documentCommands.includes(id);
const auditKinds: Record<string,AuditKind> = {'audit.run.links':'broken_links','audit.run.duplicates':'duplicates','audit.run.contradictions':'contradictions'};
type Target = { project:string|null; docsRoot:string; panel?:string; element:HTMLElement|null; path?:string; line?:number; folder?:boolean; adapters: Map<string,{adapter:Adapter;identity:string|number|undefined}> };
export interface WorkspaceCommands {
  api: DockviewApi;
  host: HTMLElement;
  open: (kind:Kind)=>void;
  search: ()=>void;
  reset: ()=>void;
  palette: { open:(items:Choice[],title?:string,more?:More)=>void; close:(restore?:boolean)=>void; isOpen:()=>boolean };
  resize: (id:string)=>void;
}
export function workspaceCommands(options:WorkspaceCommands) {
  const { api, host, palette } = options;
  function capture():Target {
    const element=document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel=api.groups.find(group=>!!element && group.element.contains(element))?.activePanel ?? api.activePanel;
    // Пути вида worktree совпадают с путями основного checkout: `target.*` по ним действовал бы на его файл.
    const own=inWorktree(element)?null:element;
    const doc=documentAt(own), folder=folderAt(own);
    const adapters=new Map<string,{adapter:Adapter;identity:string|number|undefined}>();
    for(const c of catalog) {const adapter=adapterFor(c.id,element);if(adapter)adapters.set(c.id,{adapter,identity:adapter.identity?.()});}
    return {project:app.current,docsRoot:app.docsRoot,panel:panel?.id,element,path:doc?.path??folder?.path,line:doc?.line,folder:!doc&&!!folder,adapters};
  }
  /** Команда документа или графа без фокуса в нём (палитра) берёт документ или граф активной вкладки. */
  function panelAdapter(id:string,target:Target):Adapter|undefined {
    const panel=target.panel?api.getPanel(target.panel):undefined;
    return target.adapters.get(id)?.adapter ?? adapterFor(id, panel?.view?.content.element.querySelector<HTMLElement>(id.startsWith('graph.')?'.pgw':'section.document')??null);
  }
  function reason(id:string,target:Target):string|undefined {
    const command=catalog.find(c=>c.id===id)!;
    if (command.future) return command.future;
    // Под экраном настроек рабочая область не видна: команда вкладки, документа или графа подействовала бы вслепую.
    if (app.view==='settings'&&['panel','document','editor','graph'].includes(command.context)) return 'Сначала закройте настройки';
    if (target.project!==app.current) return 'Проект уже изменён';
    if (target.docsRoot!==app.docsRoot) return 'Папка документации уже изменилась';
    if (target.panel&&!api.getPanel(target.panel)) return 'Вкладка уже закрыта';
    const captured=target.adapters.get(id);
    if(captured) { const {adapter,identity}=captured; if(!adapter.element.isConnected||adapterFor(id,target.element)!==adapter||identity!==adapter.identity?.())return 'Цель уже изменилась'; return adapter.reason(); }
    if (['commands.open','search.open','search.main','settings.open','settings.keybindings','project.add','project.choose','panel.open','layout.reset','notifications.readAll','notifications.clear','notifications.open','search.scope','search.scopeClear','search.options'].includes(id)||id.startsWith('panel.open.')) return;
    if (panelCommand(id)) { const adapter=panelAdapter(id,target); return adapter?adapter.reason():id.startsWith('graph.')?'Откройте вкладку «Граф»':'Откройте документ'; }
    if (auditKinds[id]) {
      if (!app.current) return 'Проект не выбран';
      const audit=app.audits.summary(auditKinds[id]);
      return app.audits.busy?'Операция выполняется':audit&&isBusy(audit)?'Аудит уже идёт':undefined;
    }
    if (id==='document.open') return app.current?undefined:'Проект не выбран';
    if (id==='document.newWindow') return target.path&&!target.folder?undefined:'Выберите документ';
    if (id.startsWith('project.')) return app.current?undefined:'Проект не выбран';
    if (['file.create','folder.create','target.rename','target.move','target.delete','target.style','target.checkIndex','target.openExternal'].includes(id)) return 'Выберите строку дерева';
    if (id.startsWith('target.')) return target.path&&(!target.folder||id!=='target.open')?undefined:'Выберите файл или папку';
    if (id==='tab.closeOthers'||id==='tab.closeRight') {
      const tab=target.panel?tabState(target.panel):undefined; if(!tab) return 'Нет активной вкладки';
      return id==='tab.closeOthers'?(tab.others?undefined:noOtherTabs):(tab.right?undefined:noRightTabs);
    }
    if (['panel.next','panel.previous','tab.next','tab.previous','tab.close','tab.move','panel.resize'].includes(id)) return target.panel?undefined:'Нет активной вкладки';
    return 'Выберите соответствующую строку или панель';
  }
  function tabState(id:string):TabState|undefined {
    const panel=api.getPanel(id); if(!panel) return;
    const panels=panel.group.panels, index=panels.indexOf(panel);
    return {others:panels.length-1,right:panels.length-1-index,canMove:api.groups.length>1||panels.length>1};
  }
  /** НФТ-5: вкладка с несохранёнными правками закрывается только после записи или решения пользователя. */
  async function closePanel(panel:IDockviewPanel):Promise<boolean> {
    // `project` вкладки — ключ вида: у копии worktree свой буфер, отдельный от документа основного checkout.
    const params=panel.params as {kind?:string;project?:string;hit?:{path:string}}|undefined;
    if(params?.kind==='document'&&params.hit&&!(await confirmClose(params.project??app.current,params.hit.path))) return false;
    panel.api.close(); return true;
  }
  function focus(id:string) {
    const panel=api.getPanel(id); if(!panel) return;
    panel.api.setActive(); panel.group.element.scrollIntoView?.({block:'nearest',inline:'nearest'});
    const element=[...panel.group.element.querySelectorAll<HTMLElement>('.dv-content-container textarea:not(:disabled), .dv-content-container button:not(:disabled), .dv-content-container input:not(:disabled)')].find(node=>!!node.getClientRects().length) ?? panel.group.element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? panel.group.element;
    if (element.tabIndex<0) element.tabIndex=0; element.focus();
  }
  function show(target=capture()) { palette.open(catalog.map(c=>({id:c.id,title:`${c.category} · ${c.title}`,hint:keybindings.hint(c.id),reason:reason(c.id,target),run:()=>execute(c.id,target)}))); }
  /** `Ctrl+O` (Т-40): документы проекта по названию, ниже поиск по смыслу; `Enter` — вкладкой, `Alt+Enter` — в новом окне. */
  function openByName() {
    const project=app.current!, targets=documentTargets(app.tree,app.docsRoot,true);
    const choice=(t:{path:string;docs:string;title:string},semantic=false):Choice=>({id:t.path,title:t.title,hint:semantic?`${t.docs} · по смыслу`:t.docs,
      run:()=>app.openDocument({path:t.path,title:t.title,first_line:0,last_line:0,focus:true}),alt:()=>app.openInNewWindow(t.path)});
    const semantic:More=async query=>{
      const output=await call<SearchOutput>('search',{cwd:project,project,query,modules:[],files:[],limit:10});
      const byPath=new Map(targets.map(t=>[t.path,t]));
      return output.results.flatMap(r=>byPath.get(r.path)??[]).filter((t,i,all)=>all.findIndex(o=>o.path===t.path)===i).map(t=>choice(t,true));
    };
    palette.open(targets.map(t=>choice(t)),'Открыть документ',semantic);
  }
  async function execute(id:string,target=capture()) {
    const unavailable=reason(id,target); if(unavailable) { app.flash(unavailable,true); return; }
    const adapter=panelCommand(id)?panelAdapter(id,target):target.adapters.get(id)?.adapter;
    if(adapter) { if(!adapter.element.isConnected) {app.flash('Цель уже удалена',true);return;} await adapter.run(); return; }
    if(id==='commands.open') {show(target);return;}
    if(auditKinds[id]) {options.open('audits');await app.audits.run(auditKinds[id]);return;}
    if(id==='search.open') {options.search();return;}
    if(id==='search.main') {app.openSearch(); options.open('search'); await tick(); host.querySelector<HTMLElement>('textarea')?.focus();return;}
    if(id==='settings.open'||id==='settings.keybindings') {options.open('settings'); app.openSettings(id==='settings.keybindings'?'keybindings':'models');return;}
    if(id==='panel.open') {palette.open(Object.entries(panelTitles).map(([kind,title])=>({id:kind,title,run:()=>options.open(kind as Kind)})),'Открыть панель');return;}
    if(id.startsWith('panel.open.')) {options.open(id.slice(11) as Kind);return;}
    if(id==='layout.reset') {if(window.confirm('Сбросить раскладку? Документы и сочетания сохранятся.')) options.reset();return;}
    if(id==='document.open') {openByName();return;}
    if(id==='document.newWindow') {await app.openInNewWindow(target.path!);return;}
    if(id==='project.add') {await app.addProject();return;}
    if(id==='project.choose') {await tick();document.querySelector<HTMLElement>('.workspace .proj')?.focus();return;}
    if(id==='project.remove') {app.requestDeleteProject(target.project!);return;}
    if(id==='project.checkIndex') {await app.reindexCheck(target.project!);return;}
    if(id==='notifications.readAll') {app.readNotifications();return;}
    if(id==='notifications.clear') {app.clearNotifications();return;}
    if(id==='notifications.open') {host.parentElement?.querySelector<HTMLElement>('.bell')?.focus();return;}
    if(id==='search.scopeClear') {app.clearSelection();return;}
    if(id==='search.scope'||id==='search.options') {options.search();await tick();document.querySelector<HTMLElement>(id==='search.scope'?'dialog[open] aside input':'dialog[open] select')?.focus();return;}
    if(id.startsWith('target.')) {
      if(id==='target.open') await app.openDocument({path:target.path!,title:target.path!,first_line:target.line??1,last_line:target.line??1});
      else if(target.folder) {const pinned=await folderTarget(target.project!,target.docsRoot,target.path!);const result=await folderAction(pinned.id,id==='target.reveal'?'open':'path');if(id==='target.copyPath') await copyText(result.absolute);}
      else {const result=await documentAction(target.project!,target.path!,id==='target.reveal'?'reveal':'path');if(id==='target.copyPath') await copyText(result);}
      return;
    }
    const panel=api.getPanel(target.panel!);if(!panel)return;
    if(id==='panel.next'||id==='panel.previous') {
      const groups=[...api.groups].sort((a,b)=>{const x=a.element.getBoundingClientRect(),y=b.element.getBoundingClientRect();return Math.abs(x.left-y.left)>10?x.left-y.left:x.top-y.top;});
      const next=groups[(groups.indexOf(panel.group)+(id==='panel.next'?1:-1)+groups.length)%groups.length]; if(next.activePanel)focus(next.activePanel.id);return;
    }
    if(id==='tab.next'||id==='tab.previous') {const tabs=panel.group.panels;focus(tabs[(tabs.indexOf(panel)+(id==='tab.next'?1:-1)+tabs.length)%tabs.length].id);return;}
    if(id==='tab.close') {
      if(!(await closePanel(panel)))return;
      if(api.activePanel)focus(api.activePanel.id);return;
    }
    if(id==='tab.closeOthers'||id==='tab.closeRight') {
      const panels=[...panel.group.panels], index=panels.indexOf(panel);
      for(const other of id==='tab.closeOthers'?panels.filter(p=>p!==panel):panels.slice(index+1)) if(!(await closePanel(other)))break;
      if(api.activePanel)focus(api.activePanel.id);return;
    }
    if(id==='panel.resize') {options.resize(panel.id);return;}
    if(id==='tab.move') {
      const source=panel.group;
      const check=()=>{const error=reason(id,target);if(error||panel.group!==source)throw new Error(error??'Исходная группа уже изменилась');};
      const choices:Choice[]=api.groups.filter(g=>g!==source).map(g=>({id:g.id,title:g.panels.map(p=>p.title).join(', '),run:()=>{check();if(!api.groups.includes(g))throw new Error('Целевая группа уже закрыта');panel.api.moveTo({group:g,position:'center'});}}));
      for(const [position,title] of [['left','Слева'],['right','Справа'],['top','Сверху'],['bottom','Снизу']] as const) {
        const rect=panel.group.element.getBoundingClientRect();
        choices.push({id:position,title:`${title} от текущей группы`,reason:panel.group.panels.length<2?'В группе одна вкладка':(position==='left'||position==='right'?rect.width<500:rect.height<280)?'Недостаточно места':undefined,run:()=>{check();panel.api.moveTo({group:source,position});}});
      }
      palette.open(choices,'Переместить вкладку');
    }
  }
  let composing=false;
  const start=()=>{composing=true;},end=()=>{composing=false;};
  function route(event:KeyboardEvent) {
    if(event.defaultPrevented||composing||event.isComposing||event.repeat||keybindings.recording||app.consentOpen||app.deletingProject||document.querySelector('[data-command-blocked="true"]'))return;
    const command=keybindings.match(event);if(!command)return;
    if(palette.isOpen() && command.id==='commands.open') {event.preventDefault();palette.open([]);return;}
    const modal=[...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
    if(modal&&(palette.isOpen()||!['search.open','commands.open'].includes(command.id)||modal.getAttribute('aria-label')!=='Глобальный поиск'))return;
    if(document.querySelector('[role="menu"]'))return;
    const target=capture();if(reason(command.id,target))return;
    // Клавиша команды документа или графа не перехватывается, пока фокус не в нём и не на его вкладке.
    if(panelCommand(command.id)&&!target.adapters.has(command.id)&&!target.element?.closest('[role="tab"]'))return;
    event.preventDefault();event.stopImmediatePropagation();void execute(command.id,target).catch(e=>app.flash(String(e),true));
  }
  window.addEventListener('keydown',route);window.addEventListener('compositionstart',start);window.addEventListener('compositionend',end);
  const unregister=registerTabHost({
    // Содержимое панели при рендерере «always» лежит вне элемента группы: ищем панель по её собственным элементам.
    panelAt:element=>{
      const own=element.closest<HTMLElement>('[data-workspace-panel]')?.dataset.workspacePanel;
      return own&&api.getPanel(own)?own:api.panels.find(panel=>panel.view.content.element.contains(element))?.id;
    },
    state:tabState,
    run:(id,panelId)=>execute(id,{...capture(),panel:panelId}),
  });
  return { execute,show,focus,dispose:()=>{unregister();window.removeEventListener('keydown',route);window.removeEventListener('compositionstart',start);window.removeEventListener('compositionend',end);} };
}
