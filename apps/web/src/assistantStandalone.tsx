import {ThemeProvider} from '@mui/material/styles';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {StrictMode} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {setStandaloneProductScope,currentProductScope} from './api/productScope';
import {createPonderosaTheme} from './theme';
import {MobileNavigationProvider} from './components/MobileNavigationContext';
import {MutationNotificationProvider} from './components/MutationNotifications';
import {PrimaryHeaderActionsProvider} from './components/PrimaryHeaderActions';
import {WorkspaceErrorBoundary} from './components/WorkspaceErrorBoundary';
import {OutputAgentApp} from './components/OutputAgentApp';
import {confirmUnsavedNavigation,reloadBlockers} from './reloadSafety';
import type {AssistantMountApi,AssistantMountProps,AssistantMountWindow} from './assistantMount';

setStandaloneProductScope('branches');
let root:Root|undefined;
const queryClient = new QueryClient({defaultOptions:{queries:{staleTime:15_000,refetchOnWindowFocus:true}}});
function render(props:AssistantMountProps){
 if(!root)return;
 root.render(<StrictMode><QueryClientProvider client={queryClient}><ThemeProvider theme={createPonderosaTheme(props.colorMode,'assistant')}><MutationNotificationProvider notifier={props.notify}><MobileNavigationProvider onOpen={props.onOpenNavigation}><PrimaryHeaderActionsProvider onOpenProviderSettings={props.onOpenProviderSettings}><WorkspaceErrorBoundary title="Assistant could not display its conversation."><OutputAgentApp embedded colorMode={props.colorMode} onToggleColorMode={props.onToggleColorMode} returnTo={props.returnTo} onIdentityChanged={props.onIdentityChanged}/></WorkspaceErrorBoundary></PrimaryHeaderActionsProvider></MobileNavigationProvider></MutationNotificationProvider></ThemeProvider></QueryClientProvider></StrictMode>);
}
const api:AssistantMountApi={
 // The separately bundled roots share one document and must generate distinct accessible IDs.
 mount(host,props){
  if(root)throw Error('Assistant already mounted');
  root=createRoot(host,{identifierPrefix:'assistant-'});
  try { render(props); }
  catch (error) { root.unmount();root=undefined;throw error; }
 },
 update(props){render(props);},
 unmount(){
  root?.unmount();
  root=undefined;
  // Reauthorize the exact owner on return before displaying cached history.
  queryClient.removeQueries({predicate:({queryKey})=>queryKey[0]==='assistant-status'||
   queryKey[0]==='branch-chat-owner'||(queryKey[0]==='agent'&&queryKey[2]===1)});
  void queryClient.invalidateQueries({refetchType:'none'});
 },
 canLeave:confirmUnsavedNavigation,
 blockers:reloadBlockers,
 productScope:currentProductScope,
};
(window as AssistantMountWindow).__ponderosaAssistantMount=api;
