import {BRANCH_RUN_STATUSES,type BranchAttentionDto,type BranchContextDto,type BranchRunStatus} from "@ponderosa/core";
import { parseRoute, navigationPreservesSettings, type Route } from './routing.js';
import { routeToPath, type ProjectRoute } from './routeRegistry.js';

export const branchTabs = ['workflow', 'executions', 'chats', 'settings'] as const;
export type BranchTab = typeof branchTabs[number];
export type BranchGlobalView = 'general' | 'providers' | 'notifications' | 'activity' | 'profile' | 'usage' | 'status';
export const branchSettingsSection=(view:BranchGlobalView):NonNullable<Extract<Route,{kind:'settings'}>['section']>=>view==='status'?'providers':view==='usage'?'activity':view;
export interface BranchRoute {
  branchId?: string;
  tab: BranchTab;
  executionId?: string;
  stepExecutionId?: string;
  fromRadarResearch?: boolean;
  chatId?: string;
  creationKey?: string;
  attentionId?: string;
  diagnosticId?: string;
  workspace?: ProjectRoute;
  global?: BranchGlobalView;
  executionFilters?: readonly BranchRunStatus[];
  settingsSection?: 'variables' | 'execution-controls';
}

/** The model draft stays in BranchesWorkspace; editor-local fields need its panel mounted. */
export function retainedBranchDrafts(current: BranchRoute, next: BranchRoute): { workflow: boolean; editor: boolean; settings: boolean; localKeys: string[] } {
  const workflow = Boolean(current.branchId && current.branchId === next.branchId);
  return { workflow, localKeys:workflow&&!current.global&&!next.global?[`branch-settings:${current.branchId}:parameters`,`branch-settings:${current.branchId}:limits`,`branch-execution-budget:${current.branchId}`,`branch-capabilities:${current.branchId}`,`branch-availability:${current.branchId}`,`branch-deletion:${current.branchId}`]:[], editor: workflow && !next.global, settings:Boolean(current.global&&next.global&&navigationPreservesSettings({kind:'settings',section:branchSettingsSection(current.global)},{kind:'settings',section:branchSettingsSection(next.global)})) };
}

/** Product navigation wraps the existing typed workspace routes, including focus IDs. */
export function parseBranchRoute(search: string): BranchRoute {
  const query = new URLSearchParams(search);
  const diagnosticId = query.get('diagnostic');
  if (diagnosticId) return {tab:'workflow',diagnosticId};
  const tab = query.get('tab');
  const requestedStates = new Set(query.getAll('state'));
  const executionFilters = BRANCH_RUN_STATUSES.filter(state => requestedStates.has(state));
  const executionId = query.get('execution') || undefined;
  const global = query.get('settings');
  const nested = query.get('workspace');
  const location = nested?.startsWith('/projects/') ? new URL(nested, 'http://ponderosa.invalid') : undefined;
  const workspace: Route | undefined = location ? parseRoute(location.pathname, location.search) : undefined;
  const selectedTab=tab === 'parameters' ? 'settings' : branchTabs.includes(tab as BranchTab) ? tab as BranchTab : executionId ? 'executions' : 'workflow';
  return {
    tab:selectedTab,
    ...(tab === 'parameters' ? {settingsSection:'variables' as const} : tab === 'settings' && ['variables','execution-controls'].includes(query.get('section') ?? '') ? {settingsSection:query.get('section') as NonNullable<BranchRoute['settingsSection']>} : {}),
    ...(query.get('branch') ? { branchId: query.get('branch')! } : {}),
    ...(executionId ? { executionId } : {}),
    ...(executionId && query.get('step') ? { stepExecutionId: query.get('step')! } : {}),
    ...(selectedTab==='executions' && executionId && query.get('step') && query.get('source')==='job-radar-research' ? { fromRadarResearch:true } : {}),
    ...(query.get('attention') ? { attentionId: query.get('attention')! } : {}),
    ...(query.get('createChat') ? { creationKey: query.get('createChat')! } : {}),
    ...(query.get('chat') ? { chatId: query.get('chat')! } : {}),
    ...(workspace && 'projectId' in workspace && workspace.projectId ? { workspace: workspace as ProjectRoute } : {}),
    ...(['general','providers','notifications','activity','profile','usage','status'].includes(global ?? '') ? { global: global as BranchGlobalView } : {}),
    ...(executionFilters.length ? { executionFilters } : {}),
  };
}

export function branchRoutePath(route: BranchRoute): string {
  const query = new URLSearchParams();
  if (route.diagnosticId) return `/branches?${new URLSearchParams({diagnostic:route.diagnosticId})}`;
  if (route.branchId) query.set('branch', route.branchId);
  if (route.tab !== 'workflow' || route.executionId) query.set('tab', route.tab);
  if (route.executionId) query.set('execution', route.executionId);
  if (route.executionId && route.stepExecutionId) query.set('step', route.stepExecutionId);
  if (route.tab==='executions' && route.executionId && route.stepExecutionId && route.fromRadarResearch) query.set('source','job-radar-research');
  if (route.attentionId) query.set('attention', route.attentionId);
  if (route.creationKey) query.set('createChat', route.creationKey);
  if (route.chatId) query.set('chat', route.chatId);
  if (route.workspace) query.set('workspace', routeToPath(route.workspace));
  if (route.global) query.set('settings', route.global);
  for (const state of BRANCH_RUN_STATUSES) if (route.executionFilters?.includes(state)) query.append('state', state);
  if (route.tab === 'settings' && route.settingsSection) query.set('section', route.settingsSection);
  return `/branches${query.size ? `?${query}` : ''}`;
}

/** Wrap a shared destination only after resolving its canonical Chat owner. */
export function branchWorkspaceRoute(context:Pick<BranchContextDto,'id'|'projectId'|'branchId'|'executionId'>,workspace:ProjectRoute):BranchRoute {
  if(!context.branchId||workspace.projectId!==context.projectId||('conversationId'in workspace&&workspace.conversationId&&workspace.conversationId!==context.id))throw new Error('The destination does not belong to this Branch Chat.');
  return {branchId:context.branchId,tab:'chats',...(context.executionId?{executionId:context.executionId}:{}),chatId:context.id,workspace};
}

export function branchAttentionRoute(target:NonNullable<BranchAttentionDto['target']>,attentionId?:string):BranchRoute {
 if(target.kind==='workflow')return {branchId:target.branchId,tab:'workflow',attentionId};
 if(target.kind==='run')return {branchId:target.branchId,tab:'executions',executionId:target.executionId,stepExecutionId:target.gateId?undefined:target.stepExecutionId,attentionId};
 return {...branchWorkspaceRoute({id:target.chatId,...target},
   target.kind==='work'?{kind:'agent',projectId:target.projectId,agentId:target.agentId,view:'technical',technicalFocusId:target.focusId}
    :{kind:'conversation',projectId:target.projectId,conversationId:target.chatId,focusMessageId:target.focusMessageId}),attentionId};
}
