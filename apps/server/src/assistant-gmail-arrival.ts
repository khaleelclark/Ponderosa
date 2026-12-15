import { createHash } from 'node:crypto';
import type { AgentStore, AssistantGmailArrivalSource } from '@ponderosa/agents';
import type { AssistantTaskOwner } from '@ponderosa/core';
import { assistantGmailArrivalGrant, readAssistantHostFile } from './assistant-host-access.js';

type Grant = NonNullable<ReturnType<typeof assistantGmailArrivalGrant>>;
type Target = Parameters<AssistantGmailArrivalSource['history']>[1];
type Page = NonNullable<ReturnType<AssistantGmailArrivalSource['history']>>;
type Lease = { binding: string; start_cursor: string; expires_at: number; notified_through: string };
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const pubsub = 'https://pubsub.googleapis.com/v1/';
const gmailScope = 'https://www.googleapis.com/auth/gmail.readonly';
const pubsubScope = 'https://www.googleapis.com/auth/pubsub';
const minute = 60_000;
const day = 24 * 60 * minute;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const historyId = (value: unknown): value is string => typeof value === 'string' && /^[0-9]{1,40}$/.test(value);
const messageId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(value);
const newer = (a: string, b: string) => BigInt(a) > BigInt(b);

class GoogleStatus extends Error {
  constructor(readonly status: number) { super('Google Gmail arrival request failed'); }
}

async function google<T>(url: string, signal: AbortSignal, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(12_000)]) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GoogleStatus(response.status);
  }
  return await response.json() as T;
}

export function createAssistantGmailArrival(store: AgentStore, authorized: (owner: AssistantTaskOwner) => boolean, warn: (message: string) => void) {
  const getLease = store.sqlite.prepare('SELECT * FROM assistant_gmail_subscriptions WHERE agent_id=? AND grant_id=?');
  const renewal = store.sqlite.prepare(`INSERT INTO assistant_gmail_subscriptions
    (agent_id,grant_id,binding,start_cursor,expires_at,notified_through) VALUES(?,?,?,?,?,?)
    ON CONFLICT(agent_id,grant_id) DO UPDATE SET expires_at=excluded.expires_at
    WHERE binding=excluded.binding`);
  const setHint = store.sqlite.prepare('UPDATE assistant_gmail_subscriptions SET notified_through=? WHERE agent_id=? AND grant_id=? AND binding=?');
  const controller = new AbortController();
  const tokens = new Map<string,{token:string;expires:number;credentialHash:string}>();
  let activeBinding: string | undefined;
  let verifiedBinding: string | undefined;
  let running: Promise<void> | undefined;
  let nextPoll = 0;
  let nextSweep = 0;
  let checkedThrough: string | undefined;
  const checkedQueries = new Set<string>();
  const wanted = new Map<string,{target:Target;after:string;watchStartedAt:number}>();
  const pages = new Map<string,Page>();
  const scope = (owner: AssistantTaskOwner) => {
    if (controller.signal.aborted || !authorized(owner)) return;
    const grant = assistantGmailArrivalGrant(owner.agentId);
    if (!grant) return;
    const binding = digest([owner.agentId,owner.projectId,owner.conversationId,grant]);
    return {grant,binding};
  };
  const subscription: AssistantGmailArrivalSource['subscription'] = (owner,id) => {
    const current = scope(owner);
    if (!current || current.binding !== verifiedBinding || current.grant.id !== id) return;
    const lease = getLease.get(owner.agentId,id) as Lease | undefined;
    if (!lease || lease.binding !== current.binding || lease.expires_at <= Date.now()) return;
    return {mailboxId:current.grant.mailboxId,startCursor:lease.start_cursor,expiresAt:new Date(lease.expires_at).toISOString()};
  };

  async function accessToken(file: string, expectedScope: string) {
    const credential = readAssistantHostFile(file,true);
    const client_id = credential?.client_id;
    const client_secret = credential?.client_secret;
    const refresh_token = credential?.refresh_token;
    if (typeof client_id !== 'string' || typeof client_secret !== 'string' || typeof refresh_token !== 'string' ||
        !client_id || !client_secret || !refresh_token) throw Error('OAuth credential file is incomplete');
    const credentialHash = digest([client_id,client_secret,refresh_token]);
    const cached = tokens.get(expectedScope);
    if (cached && cached.credentialHash === credentialHash && cached.expires > Date.now()) return cached.token;
    const result = await google<{scope?:string;access_token?:string;expires_in?:number}>('https://oauth2.googleapis.com/token',controller.signal,{
      method:'POST',body:new URLSearchParams({client_id,client_secret,refresh_token,grant_type:'refresh_token'}),
    });
    if (result.scope?.trim() !== expectedScope || !result.access_token || !Number.isFinite(result.expires_in) || result.expires_in! <= 0)
      throw Error('Google arrival credential must have the exact configured OAuth scope');
    tokens.set(expectedScope,{token:result.access_token,credentialHash,expires:Date.now()+Math.min(5*minute,result.expires_in!*1000-10_000)});
    return result.access_token;
  }

  type ReadGmail = <T>(endpoint: string, body?: object) => Promise<T>;
  async function reconcile(read: ReadGmail, lease: Lease, target: Target, after: string, watchStartedAt: number): Promise<Page> {
    const arrivals = new Set<string>();
    let through: string | undefined;
    let coverage: Page['coverage'] = 'incremental';
    let pageToken: string | undefined;
    // Keep the original startHistoryId for the full page chain.
    try {
      for (let count=0; ; count++) {
        if (count===100) throw Error('Gmail history page limit exceeded');
        const query = new URLSearchParams({startHistoryId:after,historyTypes:'messageAdded',maxResults:'500'});
        if (pageToken) query.set('pageToken',pageToken);
        const page = await read<{historyId:string;nextPageToken?:string;history?:Array<{messagesAdded?:Array<{message:{id:string}}>}>}>('history?'+query);
        through = page.historyId;
        for (const event of page.history ?? []) for (const {message} of event.messagesAdded ?? []) {
          if (!messageId(message.id)) throw Error('Invalid Gmail message identity');
          arrivals.add(message.id);
        }
        pageToken = page.nextPageToken;
        if (!pageToken) break;
      }
    } catch (error) {
      if (!(error instanceof GoogleStatus) || error.status!==404) throw error;
      // Anchor before rescanning. New arrivals during the scan can still appear
      // in the next incremental pass, where durable message receipts dedupe them.
      through = (await read<{historyId:string}>('profile?fields=historyId')).historyId;
      coverage = 'from_start';
    }
    if (!historyId(through) || newer(after,through)) throw Error('Invalid Gmail history checkpoint');

    const matching = new Set<string>();
    if (arrivals.size || coverage==='from_start') {
      pageToken = undefined;
      for (let count=0; ; count++) {
        if (count===100) throw Error('Gmail inbox page limit exceeded');
        const query = new URLSearchParams({labelIds:'INBOX',q:`after:${Math.floor(watchStartedAt/1000)-1} ${target.query}`,maxResults:'500',
          fields:'messages(id),nextPageToken'});
        if (pageToken) query.set('pageToken',pageToken);
        const page = await read<{messages?:Array<{id:string}>;nextPageToken?:string}>('messages?'+query);
        for (const {id} of page.messages ?? []) {
          if (!messageId(id)) throw Error('Invalid Gmail message identity');
          if (coverage==='incremental' && !arrivals.has(id)) continue;
          try {
            const message = await read<{internalDate:string;labelIds?:string[]}>(`messages/${id}?format=full&fields=internalDate,labelIds`);
            const receivedAt = Number(message.internalDate);
            if (!historyId(message.internalDate) || !Number.isSafeInteger(receivedAt))
              throw Error('Gmail message is missing a valid internal date');
            if (receivedAt < watchStartedAt || !message.labelIds?.includes('INBOX')) continue;
          } catch (error) {
            if (error instanceof GoogleStatus && error.status===404) continue;
            throw error;
          }
          matching.add(id);
          if (matching.size>1000) throw Error('Gmail matching inbox results exceed the reconciliation limit');
        }
        pageToken=page.nextPageToken;
        if (!pageToken) break;
      }
    }
    return {from:coverage==='from_start'?lease.start_cursor:after,through,coverage,matchingInboxMessageIds:[...matching]};
  }

  async function poll(owner: AssistantTaskOwner, grant: Grant, binding: string, requests: typeof wanted) {
    const assertCurrent = () => {
      if (scope(owner)?.binding !== binding) throw Error('Gmail arrival grant changed');
    };
    const request = <T>(url: string, token: string, body?: object) => {
      assertCurrent();
      return google<T>(url,controller.signal,{headers:{Authorization:'Bearer '+token,
        ...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    };
    let lease = getLease.get(owner.agentId,grant.id) as Lease | undefined;
    if (lease && lease.binding!==binding) throw Error('Use a new grant ID for a different Gmail binding');
    const [gmailToken,pubsubToken] = await Promise.all([
      accessToken(grant.gmailCredentialFile,gmailScope),accessToken(grant.pubsubCredentialFile,pubsubScope),
    ]);
    const read: ReadGmail = (endpoint,body)=>request(gmail+endpoint,gmailToken,body);
    const profile = await read<{emailAddress:string}>('profile?fields=emailAddress');
    if (profile.emailAddress?.toLowerCase()!==grant.email) throw Error('Gmail credential belongs to a different mailbox');
    if (!lease || lease.expires_at <= Date.now()+day) {
      const started = Date.now();
      const result = await read<{historyId:string;expiration:string}>('watch',{topicName:grant.topic,labelIds:['INBOX'],labelFilterBehavior:'include'});
      const expires = Number(result.expiration);
      if (!historyId(result.historyId) || !Number.isSafeInteger(expires) || expires<=started || expires>started+8*day)
        throw Error('Invalid Gmail watch lease');
      assertCurrent();
      renewal.run(owner.agentId,grant.id,binding,result.historyId,expires,result.historyId);
      lease = getLease.get(owner.agentId,grant.id) as Lease;
    }
    let hint = lease.notified_through;
    const subscriptionUrl = pubsub+grant.subscription;
    try {
      const {receivedMessages} = await request<{receivedMessages?:Array<{ackId:string;message:{data:string}}>}>(
        subscriptionUrl+':pull',pubsubToken,{maxMessages:25});
      const ackIds: string[] = [];
      for (const entry of receivedMessages ?? []) {
        try {
          const notice = JSON.parse(Buffer.from(entry.message.data,'base64').toString('utf8'));
          if (notice.emailAddress?.toLowerCase()!==grant.email || !historyId(notice.historyId) ||
              typeof entry.ackId!=='string' || !entry.ackId) continue;
          if (newer(notice.historyId,hint)) hint=notice.historyId;
          ackIds.push(entry.ackId);
        } catch { /* An invalid or foreign notification cannot advance this mailbox. */ }
      }
      if (ackIds.length) {
        assertCurrent();
        // Acknowledge only after the hint survives restart. The task cursor and
        // message receipts are separately committed by AssistantTaskStore.
        setHint.run(hint,owner.agentId,grant.id,binding);
        await request(subscriptionUrl+':acknowledge',pubsubToken,{ackIds});
      }
    } catch (error) {
      if (error instanceof GoogleStatus && [401,403,404].includes(error.status)) throw error;
      // An empty long pull can time out. The periodic sweep still covers missed notifications.
      if (!(error instanceof Error) || error.name!=='TimeoutError') warn('Gmail notification pull or acknowledgement failed');
    }
    assertCurrent();
    verifiedBinding=binding;
    const sweep = Date.now()>=nextSweep || checkedThrough!==hint;
    const previousKeys = [...checkedQueries];
    for (const [key,{target,after,watchStartedAt}] of requests) {
      if (!sweep && checkedQueries.has(key)) continue;
      try {
        const page = await reconcile(read,lease,target,after,watchStartedAt);
        assertCurrent();
        pages.set(key,page);
        checkedQueries.add(JSON.stringify([target.query,page.through,watchStartedAt]));
      } catch (error) {
        if (error instanceof GoogleStatus && [401,403].includes(error.status)) throw error;
        warn('Gmail history could not be reconciled; the task checkpoint was retained');
      }
    }
    for (const key of previousKeys) if (!requests.has(key)) checkedQueries.delete(key);
    if (sweep) {
      nextSweep=Date.now()+minute;
      checkedThrough=hint;
    }
  }

  return {
    subscription,
    history(owner: AssistantTaskOwner,target: Target,after: string,createdAt: string) {
      const watchStartedAt=Date.parse(createdAt);
      if (subscription(owner,target.id)?.mailboxId!==target.mailboxId || !historyId(after) || !Number.isFinite(watchStartedAt)) return;
      const key=JSON.stringify([target.query,after,watchStartedAt]);
      wanted.set(key,{target,after,watchStartedAt});
      return pages.get(key);
    },
    tick(owner: AssistantTaskOwner | undefined) {
      const current=owner && scope(owner);
      if (activeBinding!==current?.binding) {
        activeBinding=current?.binding;
        verifiedBinding=undefined;
        tokens.clear();
        wanted.clear();
        pages.clear();
        checkedQueries.clear();
        nextPoll=nextSweep=0;
        checkedThrough=undefined;
      }
      // Pages get one reconciliation pass. A read that advances no cursor
      // must not keep reporting successful checks from an old provider response.
      pages.clear();
      const requests = new Map(wanted);
      wanted.clear();
      if (!owner || !current || running || Date.now()<nextPoll) return;
      nextPoll=Date.now()+15_000;
      running=poll(owner,current.grant,current.binding,requests).catch(()=>{
        verifiedBinding=undefined;
        tokens.clear();
        pages.clear();
        checkedQueries.clear();
        if (!controller.signal.aborted) warn('Gmail arrival source needs its configured mailbox and subscription connection');
      }).finally(()=>{ running=undefined; });
      return running;
    },
    requestStop() { controller.abort(); },
    async stop() { controller.abort(); await running; },
  };
}
