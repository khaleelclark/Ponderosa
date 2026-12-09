import type { AgentStore, CoordinationV3Store } from '@ponderosa/agents';
import type { BranchDiagnosticDto } from '@ponderosa/core';
import { branchAttentionChat } from './branch-attention.js';
import { activeChatResourceOwner } from './branch-resource-owner.js';
import { jobRadarService, readJobRadarResponse } from './job-radar-service.js';

const unavailable = {state:'unavailable'} as const;
const isId = (id: unknown): id is string => typeof id === 'string' && /^[\w.:-]{1,255}$/.test(id);

function radarReturnUrl(jobId: string, returnPath: unknown) {
  const defaultPath = '/#inbox/' + encodeURIComponent(jobId);
  const origin = URL.parse(process.env.PONDEROSA_JOB_RADAR_OPERATOR_ORIGIN ?? '');
  if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(origin.hostname)))) return;
  const paths = ['inbox','backlog','locations','submitted','trash'].map(page => '/#' + page + '/' + encodeURIComponent(jobId));
  return new URL(typeof returnPath === 'string' && paths.includes(returnPath) ? returnPath : defaultPath,origin).href;
}

export async function resolveBranchDiagnostic(
  {store,coordination}: {store:AgentStore;coordination:CoordinationV3Store},
  attemptId: string,
): Promise<BranchDiagnosticDto> {
  const authority = jobRadarService('/internal/branches/diagnostic');
  const branchId = process.env.PONDEROSA_JOB_RADAR_BRANCH_ID;
  if (!authority || !branchId || !isId(attemptId)) return unavailable;
  authority.url.searchParams.set('attemptId',attemptId);
  let observation: Awaited<ReturnType<typeof readJobRadarResponse>>;
  try {
    const response = await fetch(authority.url,{
      headers:{authorization:`Bearer ${authority.token}`}, redirect:'error', signal:AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable;
    }
    observation = await readJobRadarResponse(response);
  } catch {
    return unavailable;
  }
  if (!observation || observation.attemptId !== attemptId || observation.branchId !== branchId) return unavailable;
  const {jobId,projectId,chatId,agentId,runId,deliveryId,messageId,requestId,packetRevision,approvalRecorded,blocker,submissionState} = observation;
  if (!isId(jobId) || !isId(projectId) || !isId(chatId) || !isId(agentId) ||
      [runId,deliveryId,messageId,requestId].some(id => id !== undefined && !isId(id)) ||
      typeof packetRevision !== 'number' || !Number.isSafeInteger(packetRevision) || packetRevision < 0 ||
      typeof approvalRecorded !== 'boolean' || typeof blocker !== 'string' || !blocker.trim() || blocker.length > 3000 ||
      (submissionState !== undefined && submissionState !== 'not_dispatched' && submissionState !== 'blocked' && submissionState !== 'uncertain')) return unavailable;

  const chat = branchAttentionChat(store,chatId);
  const owner = activeChatResourceOwner(store,'agent',agentId);
  const agent = owner && store.getAgent(agentId);
  if (!chat || chat.branchId !== branchId || chat.projectId !== projectId || chat.executionId ||
      !owner || owner.branchId !== branchId || owner.projectId !== projectId ||
      !agent || agent.conversationId !== chatId) return unavailable;

  const summary = {
    state:'available',source:'Job Radar',agentName:agent.title,blocker,packetRevision,approvalRecorded,
    submissionState:submissionState ?? 'blocked',returnUrl:radarReturnUrl(jobId,observation.returnPath),
  } as const;
  const work = (kind: 'run'|'activation'|'request', recordId: string): BranchDiagnosticDto => {
    const item = coordination.agentWorkItems({projectId,conversationId:chatId,agentId,focusId:`${kind}:${recordId}`,limit:1})
      .items.find(item => item.kind === kind && item.referenceIds.includes(recordId) && item.agentIds.includes(agentId));
    if (!item) return unavailable;
    return {
      ...summary,record:{kind:kind === 'activation' ? 'delivery' : kind,id:item.recordId},
      target:{kind:'work',...chat,agentId,focusId:item.id},
    };
  };
  if (isId(runId)) {
    const run = work('run',runId);
    if (run.state === 'available' || !(isId(deliveryId) && isId(messageId))) return run;
  }

  if (isId(requestId)) {
    const request = coordination.getRequest(requestId);
    if (request?.recipientAgentId !== agentId || request?.projectId !== projectId || request?.conversationId !== chatId) return unavailable;
    return work('request',requestId);
  }

  if (isId(messageId)) {
    const message = store.getCommunicationEvent(projectId,messageId);
    if (!message || message.conversationId !== chatId || message.sender.kind !== 'user' || message.intent !== 'user_dm' ||
        !(message.audience.kind === 'user_agent' && message.audience.agentId === agentId ||
          message.audience.kind === 'user_agents' && message.audience.agentIds.includes(agentId))) return unavailable;
    if (isId(deliveryId)) {
      const linked = store.sqlite.prepare(`
        SELECT 1 FROM activation_sources source JOIN runtime_communications message ON message.id=source.source_id
        WHERE source.activation_id=? AND source.source_kind='communication' AND message.project_id=?
          AND (message.id=? OR json_extract(message.payload_json,'$.communication.eventId')=?)
      `).get(deliveryId,projectId,messageId,messageId);
      return linked ? work('activation',deliveryId) : unavailable;
    }
    return {...summary,record:{kind:'message',id:messageId},target:{kind:'chat',...chat,focusMessageId:messageId}};
  }

  return deliveryId === undefined ? summary : unavailable;
}
