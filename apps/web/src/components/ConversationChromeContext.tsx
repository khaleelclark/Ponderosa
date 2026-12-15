import {createContext} from 'react';
/** Canonical direct conversations share compact contact chrome and calm empty states. */
export const ConversationChromeContext=createContext<{assistantAgentId?:string;activityOpen?:boolean;closeActivity?():void;statusHost:HTMLElement|null;browserActionHost?:HTMLElement|null;callActionsHost:HTMLElement|null}|undefined>(undefined);
