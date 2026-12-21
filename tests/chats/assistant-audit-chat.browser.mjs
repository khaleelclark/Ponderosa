import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,until} from '../shared/fixture.mjs';

const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
for(const width of (process.env.PONDEROSA_AUDIT_WIDTH?[Number(process.env.PONDEROSA_AUDIT_WIDTH)]:[1440,390,320])){
  const f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist',import.meta.url))});
  const prefix='/api/branches/engine';
  let browser;
  try {
    const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const origin=await f.listen();
    const send=text=>f.api('POST',`${prefix}/agents/${app.agentId}/messages`,{text,idempotencyKey:randomUUID(),activeRunDelivery:'steer'}).then(f.ok);
    const branch=f.ok(await f.api('POST','/api/branches',{name:'Audit fixture workflow',idempotencyKey:randomUUID()}));
    const branchId=branch.id;
    const chat=f.ok(await f.api('POST',`/api/branches/${branchId}/chats`,{label:'Audit fixture Chat',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
    const assistantChat=f.ok(await f.api('GET',prefix+'/conversations/'+app.chatId)).conversation;
    const fileBytes='Readable disposable workspace file.';
    await writeFile(join(assistantChat.workingDirectory,'link-fixture.txt'),fileBytes);
    let links, artifact;
    f.plans.set(app.agentId,[{run:async(session,input)=>{
      const [communicationEventId]=JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
      const tool=async(name,args)=>{
        const result=await session.tool(name,args);
        assert(result.success,result.text);
        return JSON.parse(result.text);
      };
      const {task}=await tool('ponderosa_assistant_task',{operation:'create',assignment:{communicationEventId,outcome:'Inspect fixture gate',acceptanceCriteria:['Find the waiting gate']}});
      const saved=await tool('ponderosa_branches',{operation:'save',branchId,versionId:'',idempotencyKey:'audit-save',
        definition:{schema:'ponderosa.branch.v1',name:'Audit fixture workflow',entry:'review',trigger:{kind:'manual'},
          steps:[{id:'review',kind:'human_gate',prompt:'Review the isolated sample',editable:false}],edges:[],controls:[],
          policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{}}});
      const {executionId}=await tool('ponderosa_branches',{operation:'start',branchId,versionId:saved.versionId,
        bindingRevisionId:saved.bindingRevisionId,input:'sample',idempotencyKey:'audit-start',taskId:task.id});
      const detail=await until(async()=>{
        const value=f.ok(await f.api('GET','/api/branch-executions/'+executionId));
        return value.gates.some(gate=>gate.state==='waiting')&&value;
      },'waiting gate');
      const step=detail.steps.find(step=>step.stepId==='review');
      const branchRead=await tool('ponderosa_branches',{operation:'inspect',branchId});
      const executionRead=await tool('ponderosa_branches',{operation:'execution',branchId,executionId});
      const {chat:core}=await tool('ponderosa_workspace_create_chat',{label:'Ponderosa Branding',engine:'codex',idempotencyKey:'branding-chat'});
      const {chat:located}=await tool('ponderosa_workspace_chat_status',{chatId:core.id});
      const list=await tool('ponderosa_workspace_projects',{chatId:core.id});
      const work=await tool('ponderosa_workspace_start_work',{chatId:core.id,title:'Branding Worker',engine:'codex',
        text:'Inspect the controlled Branding brief.',idempotencyKey:'branding-work'});
      const {artifact:imported}=await tool('ponderosa_import_file',{path:'link-fixture.txt'});
      artifact=imported;
      const base=`/branches?branch=${branchId}`;
      const corePath=`/projects/${core.projectId}/chats/${core.id}`;
      assert.equal(core.href,corePath);
      assert.equal(located.href,corePath);
      assert.equal(list.items[0].href,corePath);
      assert.equal(work.chatHref,corePath);
      assert.ok(work.agentHref.endsWith('/agents/'+work.agentId));
      assert.ok(new URL(work.requestHref,origin).searchParams.get('focus')==='request:'+work.requestId);
      links=[
        ['Workflow link',branchRead.href],
        ['Executions link',origin+base+'&tab=executions'],
        ['Exact step link',executionRead.steps.find(item=>item.id===step.id).href],
        ['Branch Chat link',base+`&tab=chats&chat=${chat.id}`],
        ['Foreign Branch link','https://fixture.invalid'+base+'&tab=workflow'],
        ['Unavailable workflow link','/branches?branch='+randomUUID()+'&tab=workflow'],
        ['Run without owner link','branches?execution='+executionId],
        ['Ponderosa Branding','/chat/'+core.id,corePath],
        ['Branch Chat without tab',`/branches?chat=${chat.id}`,`/branches?chat=${chat.id}&branch=${branchId}&tab=chats`],
        ['Branch Chat with explicit Workflow tab',base+`&tab=workflow&chat=${chat.id}`],
        ['Branch Chat with conflicting owner',`/branches?chat=${chat.id}&branch=${randomUUID()}`,null,'Workflow unavailable.'],
        ['Branch Chat with conflicting execution',`/branches?chat=${chat.id}&execution=${executionId}`,null,'Workflow unavailable.'],
        ['Branding canonical Chat',origin+located.href+'?view=team',corePath+'?view=team'],
        ['Legacy project Chat',`/projects/${core.projectId}?chat=${core.id}&view=agents`,corePath+'?view=agents'],
        ['Workspace Agent',work.agentHref],
        ['Workspace Request trace',work.requestHref],
        ['Plain Branch Agent',`/projects/${app.projectId}/agents/${app.agentId}?view=activity`,
          `/branches?${new URLSearchParams({branch:app.branchId,tab:'chats',chat:app.chatId,workspace:`/projects/${app.projectId}/agents/${app.agentId}?view=activity`})}`],
        ['Missing Chat','/chat/'+randomUUID(),null,'Chat unavailable.'],
        ['Conflicting Chat owner',`/projects/${app.projectId}?chat=${core.id}`,null,'Chat unavailable.'],
        ['Unavailable artifact',`/projects/${core.projectId}/artifacts/missing`,null,'Artifact unavailable.'],
        ['Unavailable step',base+`&tab=executions&execution=${executionId}&step=${randomUUID()}`,null,'Workflow unavailable.'],
        ['Legacy artifact',`/projects/${app.projectId}/artifacts/${encodeURIComponent(artifact.id)}/download`,null,'download'],
        ['Canonical artifact',origin+artifact.downloadUrl,null,'download'],
        ['Owned working file','link-fixture.txt',null,'file'],
      ];
      const text=[
        ...Array.from({length:9},(_,index)=>'Introduction paragraph '+index),
        ...links.map(([label,href])=>`[${label}](${href})`),
        ...Array.from({length:55},(_,index)=>'Transcript paragraph '+index),
      ].map(item=>'1. '+item).join('\n');
      const response=await session.tool('ponderosa_message',{text,artifactIds:[artifact.id]});
      assert(response.success,response.text);
    }}]);
    await send('Create mounted audit link evidence');
    await f.settled(app.agentId,[],prefix);
    assert(links,'Assistant published fixture links');
    const useWebKit=process.env.PONDEROSA_AUDIT_ENGINE==='webkit';
    browser=await (useWebKit?webkit:chromium).launch(useWebKit?{executablePath:process.env.PONDEROSA_WEBKIT_PATH}:
      {executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE||'/usr/bin/google-chrome',args:['--no-sandbox']});
    const context=await browser.newContext({viewport:{width,height:width===320?640:width===390?844:900},isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
    try {
      const page=await context.newPage();
      page.setDefaultTimeout(12000);
      const previews=[];
      context.on('request',request=>{
        const url=new URL(request.url());
        if (/\/files\/view|\/link-previews|\/files\/preview/u.test(decodeURIComponent(request.url())) && url.origin===origin) previews.push(request.url());
      });
      const assistantUrl=origin+'/assistant?returnTo=%2Fhome';
      await page.goto(assistantUrl);
      const editor=page.getByRole('textbox',{name:'Message',exact:true});
      const region=page.locator('.chat-scroll-region');
      const shell=page.locator('[data-composer-input-shell]');
      await editor.waitFor();
      await editor.fill('Short draft');
      assert.equal(await shell.getAttribute('data-composer-wrapped'),null);
      const wrapped=page.locator('[data-composer-wrapped]');
      await editor.press('End');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.insertText('Second line');
      await wrapped.waitFor();
      const geometry=await shell.evaluate(node=>{
        const input=node.querySelector('.composer-editor-input');
        const style=getComputedStyle(input);
        const a=node.getBoundingClientRect(),b=input.getBoundingClientRect();
        return {left:b.left-a.left+parseFloat(style.paddingLeft),top:b.top-a.top+parseFloat(style.paddingTop),
          controls:[...node.querySelectorAll('button')].filter(button=>button.getClientRects().length).map(button=>[button.getAttribute('aria-label'),button.getBoundingClientRect().height]),
          focused:document.activeElement===input,caret:window.getSelection()?.anchorOffset};
      });
      assert(geometry.left>=12&&geometry.left<=16,JSON.stringify(geometry));
      assert(geometry.top>=10&&geometry.top<=12,JSON.stringify(geometry));
      assert(geometry.controls.filter(([label])=>/send|voice|attach|capabilities|tools/iu.test(label??'')).every(([,height])=>height>=44)&&geometry.focused&&geometry.caret===11,JSON.stringify(geometry));
      await editor.fill('Paste: ');
      await editor.press('End');
      await editor.evaluate(node=>{
        const clipboardData=new DataTransfer();
        clipboardData.setData('text/plain','first line\nsecond line');
        node.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
      });
      await wrapped.waitFor();
      assert.match(await editor.textContent(),/first line.*second line/su);
      const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      let fits=1, wraps=200;
      while(wraps-fits>1){
        const length=Math.floor((fits+wraps)/2);
        await editor.fill('w'.repeat(length));
        await settle();
        if(await wrapped.count()) wraps=length;
        else fits=length;
      }
      await editor.fill('w'.repeat(fits));
      await settle();
      assert.equal(await wrapped.count(),0);
      await editor.press('End');
      await page.keyboard.insertText('w');
      await wrapped.waitFor();
      assert.equal(await editor.evaluate(node=>document.activeElement===node&&window.getSelection().anchorOffset),wraps);
      await editor.fill('w'.repeat(640));
      await wrapped.waitFor();
      assert(await editor.evaluate(node=>node.scrollHeight>node.clientHeight&&node.scrollWidth<=node.clientWidth));
      const retained='Keep me';
      await editor.fill(retained);
      await wrapped.waitFor({state:'hidden'});
      assert.equal(await page.getByRole('button',{name:'Send Message',exact:true}).count(),1);
      const attachment=page.getByLabel('Choose Files',{exact:true});
      await attachment.setInputFiles({name:'audit-fixture.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic attachment')});
      await page.getByRole('button',{name:/Remove audit-fixture/}).waitFor();
      const link=label=>region.getByRole('link',{name:label,exact:true});
      await link('Workflow link').waitFor();
      const sourceTop=width===320?340:175;
      await region.evaluate((node,top)=>{
        node.dispatchEvent(new WheelEvent('wheel',{deltaY:-2000}));
        node.scrollTop=top;
        node.dispatchEvent(new Event('scroll'));
      },sourceTop);
      await page.waitForFunction(top=>document.querySelector('.chat-scroll-region').scrollTop===top,sourceTop);
      await settle();
      const before=await region.evaluate(node=>node.scrollTop);
      for(const [index,[label,href,canonical,outcome]] of links.entries()){
        console.log(width,label);
        if(index>=7){
          const expand=region.getByRole('button',{name:'See more',exact:true}).first();
          if(await expand.isVisible()) await expand.click();
          await link(label).evaluate(el=>el.scrollIntoView({block:'center'}));
        }
        if(index===4){
          const foreign=region.locator('a').filter({hasText:label});
          assert.equal(await foreign.getAttribute('href'),href);
          assert.equal(await foreign.getAttribute('target'),'_blank');
          continue;
        }
        if(index===0&&!useWebKit&&width===1440){
          const [modified]=await Promise.all([context.waitForEvent('page',{timeout:10000}),link(label).click({modifiers:['Control']})]);
          await modified.waitForURL(origin+href);
          await modified.close();
          assert.equal(page.url(),assistantUrl);
        }
        const activate = () => index>=7 && label!=='Ponderosa Branding' ? link(label).press('Enter')
          : width<600 ? link(label).tap() : link(label).click();
        if(outcome==='download'){
          const [download]=await Promise.all([page.waitForEvent('download'),activate()]);
          assert.equal(await readFile(await download.path(),'utf8'),fileBytes);
          assert.equal(download.suggestedFilename(),'link-fixture.txt');
          continue;
        }
        if(outcome==='file'){
          assert.deepEqual(previews,[],'application links should never invoke file or web preview');
          const [file]=await Promise.all([context.waitForEvent('page'),activate()]);
          await file.getByText(fileBytes,{exact:true}).first().waitFor();
          await file.close();
          continue;
        }
        if(index===0&&width===1440) await link(label).press('Enter');
        else await activate();
        if (outcome || index===5) {
          await page.getByText(outcome ?? 'Workflow unavailable.',{exact:true}).waitFor();
        } else {
          await page.waitForURL(index===6
            ? url=>url.pathname==='/branches'&&url.searchParams.get('branch')===branchId&&url.searchParams.get('execution')===new URL(href,origin).searchParams.get('execution')
            : new URL(canonical ?? href,origin).href);
        }
        if(label==='Ponderosa Branding'){
          await page.getByText('Ponderosa Branding',{exact:true}).first().waitFor();
          await page.reload();
          assert.equal(new URL(page.url()).pathname,canonical);
          await page.getByText('Ponderosa Branding',{exact:true}).first().waitFor();
        }
        if(label==='Workspace Agent' || label==='Workspace Request trace')
          await page.getByText('Branding Worker',{exact:true}).first().waitFor();
        if(index===2){
          const tray=page.locator('[data-branch-step-tray]:visible');
          await tray.getByRole('heading',{name:'Why you’re here'}).waitFor();
          await tray.getByText('Technical Details',{exact:true}).click();
          const step=new URL(href,origin).searchParams.get('step');
          await tray.getByText('Step visit ID '+step,{exact:true}).waitFor();
        }
        if(index===3 || label==='Branch Chat without tab'){
          const chatTitle=page.locator('input[title="Audit fixture Chat"]:visible');
          await chatTitle.waitFor();
          await editor.waitFor();
          if(label==='Branch Chat without tab'){
            await page.reload();
            await page.waitForURL(origin+canonical);
            await chatTitle.waitFor();
            await editor.waitFor();
          }
        }
        await page.goBack();
        await page.waitForURL(assistantUrl);
        await editor.waitFor();
        await page.waitForFunction(text=>document.querySelector('.composer-editor-input').textContent===text,retained);
        await page.getByRole('button',{name:/Remove audit-fixture/}).waitFor();
        if(index<7) await page.waitForFunction(top=>Math.abs(document.querySelector('.chat-scroll-region').scrollTop-top)<=3,before);
      }
      assert.ok(previews.every(url=>decodeURIComponent(url).includes('link-fixture.txt')),JSON.stringify(previews));

      let release;
      const held=new Promise(resolve=>{release=resolve;});
      let emit;
      f.plans.set(app.agentId,[{run:async session=>{
        emit=event=>session.events.push(event);
        await held;
        assert((await session.tool('ponderosa_message',{text:`Synthetic final reply for ${width}`})).success);
      }}]);
      try{
        await page.getByRole('button',{name:'Scroll to latest'}).click();
        const source=`Foreground reply fixture ${width}`;
        await send(source);
        const indicator=page.locator('#assistant-reply-indicator');
        await indicator.getByRole('button',{name:'Preparing reply'}).waitFor();
        await until(()=>emit,'fixture provider session');
        const firstHeight=(await indicator.boundingBox()).height;
        emit({type:'command',command:'private fixture command',cwd:'/disposable'});
        const command=indicator.getByRole('button',{name:/is running a command/});
        await command.waitFor();
        assert.equal((await indicator.boundingBox()).height,firstHeight);
        assert.equal(await indicator.getByText('private fixture command').count(),0);
        const run=(await f.detail(app.agentId,prefix)).runs.find(run=>run.status==='running');
        await page.reload();
        await command.waitFor();
        await command.click();
        const activity=page.getByRole('dialog',{name:'Activity'});
        assert.equal(await activity.locator('[data-assistant-activity-run]').first().getAttribute('data-assistant-activity-run'),run.id);
        await activity.getByRole('button',{name:'Close Activity'}).click();
        emit({type:'tool_call',id:'read-audit-fixture',name:'read_source',input:{path:'private fixture path'}});
        await indicator.getByRole('button',{name:/is checking a source/}).waitFor({timeout:4000}).catch(async error=>{
          const detail=await f.detail(app.agentId,prefix);
          console.error(JSON.stringify({recent:detail.activity.slice(-8).map(({seq,event,executionId})=>[seq,event.type,event.name,event.message,executionId]),indicator:await indicator.allTextContents(),run:detail.runs.find(row=>row.id===run.id),health:f.ok(await f.api('GET',`${prefix}/conversations/${app.chatId}/agent-health`)).agents[0]}));
          throw error;
        });
        assert.equal(await indicator.getByText('private fixture path').count(),0);
        assert.equal((await indicator.boundingBox()).height,firstHeight);
      }finally{release();}
      await region.getByText(`Synthetic final reply for ${width}`,{exact:true}).waitFor();
      await page.locator('#assistant-reply-indicator').waitFor({state:'hidden'});
      console.log(`${useWebKit?'WebKit':'Chromium'} ${width}: mounted Branch links, draft and return position, composer and Run activity passed`);
    }finally{await context.close();}
  }finally{
    await browser?.close();
    await f.dispose();
  }
}
