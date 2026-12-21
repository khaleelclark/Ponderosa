import type {BranchDefinition,TriggerSourceConfig} from '@ponderosa/core';
import {intervalParts,scheduleOverlapLabels} from '../TriggerSourceFields';

export function scheduleTimestamp(at:string,config?:TriggerSourceConfig):string {
 const timeZone=config&&'scheduleKind'in config&&config.scheduleKind==='cron'?config.timezone:undefined;
 const date=new Date(at);
 const options={year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'} as const;
 return timeZone?`${date.toLocaleString(undefined,{...options,timeZone})} (${timeZone})`:`${date.toLocaleString(undefined,options)} (local time)`;
}

export function scheduleOverlapSummary(config?:TriggerSourceConfig):string|undefined {
 if(config&&'scheduleKind'in config&&config.scheduleKind!=='once')return scheduleOverlapLabels[config.whenRunning??'queue_all'];
}

export function workflowTriggerSummary(kind:BranchDefinition['trigger']['kind'],config?:TriggerSourceConfig):string {
 if(kind==='manual')return 'Start manually';
 if(kind==='webhook')return 'When a webhook arrives';
 if(kind==='filesystem')return 'When files change';
 if(!config||!('scheduleKind'in config))return 'On a schedule';
 if(config.scheduleKind==='interval'){
  const {value,unit}=intervalParts(config.everyMs);
  return `Every ${value} ${value==='1'?unit.slice(0,-1):unit}`;
 }
 if(config.scheduleKind==='once')return `Once on ${scheduleTimestamp(config.at,config)}`;
 return `Cron: ${config.expression} (${config.timezone})`;
}
