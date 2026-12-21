// Run after the server and Web builds. The Engine, provider and data are disposable.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fixture} from '../shared/fixture.mjs';

const {chromium} = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const evidence = await mkdtemp(path.join(tmpdir(), 'ponderosa-long-reply-'));
const f = await fixture({supportsVoiceReplyStream:true,webDist:fileURLToPath(new URL('../../apps/web/dist', import.meta.url))});
let browser;
try {
  const {app:assistant} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
  const agentId = assistant.agentId;
  const agentUrl = '/api/branches/engine/agents/' + agentId;
  const text = '## Readable reply opening\n\n**Exact message.** [Original link][source]\n\n'
    + '- First item\n- Second item\n\n'
    + '```javascript\n' + 'const retained = "fixture";\n'.repeat(90) + '```\n\n'
    + 'Readable middle paragraph.\n\n'.repeat(520)
    + 'Exact final marker 🐘\n\n[source]: https://example.com/source';
  const publish = async (payload) => {
    let receipt;
    f.plans.set(agentId,[{run:async session => {
      const result = await session.tool('ponderosa_message',payload);
      assert.equal(result.success,true,result.text);
      receipt = JSON.parse(result.text);
    }}]);
    const previous = (await f.detail(agentId,'/api/branches/engine')).runs.map(run => run.id);
    f.ok(await f.api('POST',agentUrl+'/messages',{text:'Synthetic publication request',idempotencyKey:randomUUID()}));
    await f.settled(agentId,previous,'/api/branches/engine');
    return receipt.eventId;
  };
  const direct = await publish({text,citations:[{title:'Verified fixture source',url:'https://example.com/citation'}]});
  const intentional = await publish({
    text: text.replace('Readable reply opening','Intentional document opening'),
    document: {title:'Intentional report',content:text.replace('Readable reply opening','Intentional document opening')},
  });
  const streamedText = '## Streamed reply opening\n\n' + '**Streamed paragraph.**\n\n'.repeat(900) + 'Streamed final marker';
  const beforeStream = await f.detail(agentId,'/api/branches/engine');
  f.plans.set(agentId,[{run:async (session, _input, {turnId}) => {
    const id = randomUUID(), name = 'ponderosa_reply_stream';
    session.events.push({type:'tool_call',id,name,input:{}});
    const result = await session.tool(name,{},id);
    assert.equal(result.success,true,result.text);
    const {streamId} = JSON.parse(result.text);
    session.events.push({type:'tool_result',id,output:result.text,isError:false,voiceReplyStreamId:streamId});
    for (const [kind, text] of [['start',''],['delta','## Streamed reply opening\n\n'],['complete',streamedText]]) {
      session.events.push({type:'response_text',providerTurnId:turnId,itemId:'answer',kind,phase:'final_answer',text});
    }
  }}]);
  f.ok(await f.api('POST',agentUrl+'/messages',{text:'Synthetic stream request',idempotencyKey:randomUUID()}));
  const afterStream = await f.settled(agentId,beforeStream.runs.map(run => run.id),'/api/branches/engine');
  const [streamed] = afterStream.messages.filter(message => message.role === 'assistant' && message.replyStream);
  assert.ok(streamed);
  assert.ok(streamedText.length > 20_191);
  assert.equal(streamed.document.presentation,'inline');
  assert.equal(f.ok(await f.api('GET',streamed.document.previewUrl)).content,streamedText);
  assert.equal(afterStream.messages.filter(message => message.communicationEventId === streamed.communicationEventId).length,1);
  const read = async eventId => {
    const messages = (await f.detail(agentId,'/api/branches/engine')).messages.filter(message => message.communicationEventId === eventId);
    assert.equal(messages.length,1);
    return messages[0];
  };
  const reply = await read(direct);
  assert.equal(reply.document.presentation,'inline');
  assert.equal((await read(intentional)).document.presentation,'attachment');
  assert.equal(f.ok(await f.api('GET',reply.document.previewUrl)).content,text);

  const origin = await f.listen();
  browser = await chromium.launch({headless:true,executablePath:process.env.PONDEROSA_CHROME_PATH ?? '/usr/bin/google-chrome-stable',args:['--no-sandbox']});
  for (const width of [1440,390]) {
    const context = await browser.newContext({viewport:{width,height:850},hasTouch:width===390,isMobile:width===390,serviceWorkers:'block'});
    await context.route('**/*',route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(17000);
    await page.goto(origin+'/assistant');
    const row = page.locator('.chat-message-frame').filter({has:page.getByRole('heading',{name:'Readable reply opening'})});
    const assertExcerpt = async () => {
      await row.getByRole('heading',{name:'Readable reply opening'}).waitFor();
      assert.equal(await row.count(),1);
      assert.equal(await row.getByRole('link',{name:'Open Link To example.com/source'}).getAttribute('href'),'https://example.com/source');
      assert.equal(await row.getByRole('link',{name:'Open Link To example.com/citation'}).count(),1);
      assert.equal(await row.getByText('Exact final marker 🐘').count(),0);
      assert.equal(await row.getByRole('button',{name:'Preview',exact:true}).count(),0);
      const more = row.getByRole('button',{name:'See more',exact:true});
      assert.equal(await more.getAttribute('aria-expanded'),'false');
      assert.ok(await more.getAttribute('aria-controls'));
      return more;
    };
    const more = await assertExcerpt();
    await page.screenshot({path:path.join(evidence,width+'-excerpt.png')});
    if(width === 390) await more.tap();
    else await more.press('Enter');
    await row.getByText('Exact final marker 🐘').waitFor({state:'attached'});
    assert.equal(await row.getByRole('button',{name:'See less'}).getAttribute('aria-expanded'),'true');
    assert.equal(await row.getByRole('button',{name:'Copy Code',exact:true}).count(),1);
    await page.reload();
    await assertExcerpt();
    assert.equal((await read(direct)).id,reply.id);
    const streamedRow = page.locator('.chat-message-frame').filter({has:page.getByRole('heading',{name:'Streamed reply opening'})});
    await streamedRow.getByRole('heading',{name:'Streamed reply opening'}).waitFor();
    assert.equal(await streamedRow.count(),1);
    assert.equal(await streamedRow.getByText('Streamed final marker').count(),0);
    await streamedRow.getByRole('button',{name:'See more'}).click();
    await streamedRow.getByText('Streamed final marker').waitFor({state:'attached'});
    assert.equal((await read(streamed.communicationEventId)).id,streamed.id);
    await streamedRow.getByRole('button',{name:'See less'}).press('Enter');
    const report = page.locator('.chat-message-frame').filter({hasText:'Intentional report'});
    assert.equal(await report.getByRole('link',{name:'Download',exact:true}).count(),1);
    await report.getByRole('button',{name:'Preview',exact:true}).click();
    await page.getByRole('dialog').getByRole('heading',{name:'Intentional document opening'}).waitFor();
    await page.screenshot({path:path.join(evidence,width+'-attachment.png')});
    console.log(width,'stored direct and streamed excerpts, reload and explicit document passed');
    await context.close();
  }
} finally {
  console.log('Evidence:',evidence);
  await browser?.close();
  await f.dispose(true);
}
