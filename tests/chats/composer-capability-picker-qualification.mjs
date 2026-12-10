import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fixture, until } from '../shared/fixture.mjs';
import { serveFixture } from '../shared/serve-ui-fixture.mjs';

const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const f = await fixture({providerRunPlan:()=>({run:async session=>{
  assert.equal((await session.tool('ponderosa_message',{text:'Fixture review complete.'})).success,true);
}})});
let web, browser;
try {
  f.capabilities.composerCapabilities = [
    {id:'skill:github:review',label:'github:review',kind:'skill',description:'Review a GitHub change.',status:'available',insertText:'$github:review '},
    {id:'connector:github',label:'GitHub',kind:'connector',description:'Connected to GitHub.',status:'available'},
  ];
  web = await serveFixture(f);
  browser = await chromium.launch({executablePath:process.env.CHROME_BIN ?? '/usr/bin/google-chrome',args:['--no-sandbox']});
  for (const width of [1440,390,320]) {
    const mobile = width < 600;
    const chat = await f.createChat('Editorial handoff');
    const context = await browser.newContext({viewport:{width,height:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === web.origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const navigate = target => page.goto(`${web.origin}/projects/${target.projectId}/chats/${target.id}`);
      await navigate(chat);
      const editor = page.getByLabel('Message',{exact:true});
      const choose = locator => mobile ? locator.tap() : locator.click();
      const add = page.getByRole('button',{name:'Add Attachment Or Capability',exact:true});
      const search = page.getByRole('textbox',{name:'Filter Runtime Capabilities',exact:true});
      const menu = page.getByRole('menu',{name:'Add Attachment Or Runtime Capability'});
      const selected = editor.getByLabel('Tool Review',{exact:true});
      const skill = menu.getByRole('menuitem',{name:/^Review/});
      await editor.waitFor();
      assert.equal(await editor.getByLabel(/Agent Mention/).count(),0);
      await editor.fill('Review the opening notes.');
      const previous = f.turns.length;
      await choose(page.getByRole('button',{name:'Send Message',exact:true}));
      const first = await until(()=>f.turns[previous],'ordinary start without a recent Agent');
      const reviewer = (await f.detail(first.agentId)).agent;
      await f.settled(reviewer.id);
      await page.getByText('Fixture review complete.',{exact:true}).waitFor();
      await page.reload();
      await editor.getByLabel(/^Agent Mention /).waitFor();
      assert.equal(await page.getByRole('button',{name:/^(New Agent —|Reply To )/}).count(),0);
      await editor.press('Control+End');
      await page.keyboard.insertText('left right');
      for (let index=0;index<5;index++) await page.keyboard.press('ArrowLeft');
      await choose(add);
      await search.fill('github');
      assert.equal(await menu.getByRole('menuitem',{name:'Files and folders',exact:true}).count(),0);
      assert.equal(await menu.getByRole('menuitem',{name:/^GitHub /}).getAttribute('aria-disabled'),'true');
      assert.equal(await menu.evaluate(node => node.scrollTop),0);
      if (mobile) await choose(skill);
      else { await search.press('ArrowDown'); await page.keyboard.press('Enter'); }
      await selected.waitFor();
      assert.match((await editor.innerText()).replace(/\s+/gu,' '),/left Review\s*right/);
      if (process.env.PONDEROSA_COMPOSER_CAPTURES) {
        await page.screenshot({path:`${process.env.PONDEROSA_COMPOSER_CAPTURES}/composer-${width}.png`});
      }
      await choose(selected.getByRole('button',{name:'Remove Review',exact:true}));
      await selected.waitFor({state:'detached'});
      assert.match(await editor.innerText(),/left right/);
      await choose(add);
      await choose(menu.getByRole('menuitem',{name:'Files and folders',exact:true}));
      await menu.getByRole('menuitem',{name:'Choose files',exact:true}).waitFor();
      assert.ok(await menu.getByRole('menuitem',{name:'Choose a folder',exact:true}).isVisible());
      await page.keyboard.press('Escape');
      assert.equal(await add.evaluate(node=>node===document.activeElement),true);
      await editor.press('Control+End');
      for (let index=0;index<5;index++) await page.keyboard.press('ArrowLeft');
      await choose(add);
      await search.fill('github');
      await choose(skill);
      await selected.waitFor();
      const before = f.turns.length;
      await choose(page.getByRole('button',{name:'Send Message',exact:true}));
      const turn = await until(()=>f.turns.slice(before).find(item=>item.agentId===reviewer.id),'automatic reply to the same Agent');
      assert.match(turn.input.prompt,/left \$github:review right/);
      console.log(width, 'search, explicit selection, removal, attachments, and automatic routing passed');
    } finally { await context.close(); }
  }
} finally {
  await browser?.close();
  await web?.close();
  await f.dispose();
}
