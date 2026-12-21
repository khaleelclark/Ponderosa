// Built server and web, disposable Chromium with synthetic microphone and recognition.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fixture, runtimeAttachmentPaths, until } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({ webDist: fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)) });
const chatUrl = /\/projects\/[^/]+\/chats\/[^/]+/u;
let browser;
try {
  const origin = await f.listen();
  browser = await chromium.launch({
    executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const cases = process.env.PONDEROSA_VOICE_ASSISTANT_ONLY ? [[true, true]] : [[false, false], [true, false], [false, true], [true, true]];
  for (const [phone, long] of cases) {
    const soundOnly = phone && !long;
    const reviewedText = long
      ? 'Long reviewed transcript starts here. ' + 'word '.repeat(3020) + 'End.'
      : 'Reviewed exact transcript.';
    const authoredText = soundOnly ? 'Separate typed note.' : 'Separate typed note.\n\n' + reviewedText;
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1328, height: 900 },
      hasTouch: phone, isMobile: phone, serviceWorkers: 'block',
    });
    await context.grantPermissions(['microphone'], { origin });
    await context.addInitScript(() => {
      const instances = [];
      window.recognizers = instances;
      window.SpeechRecognition = class {
        start(track) {
          this.track = track;
          this.transcript = track && !window.soundOnly ? 'Recognized recording.' : '';
          instances.push(this);
          queueMicrotask(() => this.onstart?.());
        }
        stop() {
          queueMicrotask(() => {
            if (this.transcript) this.emit([this.transcript, true]);
            this.onend?.();
          });
        }
        abort() { this.aborted = true; }
        emit(...results) {
          if (!this.interimResults && results.every(([, final]) => !final)) return;
          this.onresult?.({ results: results.map(([transcript, isFinal]) => ({ 0: { transcript }, isFinal, length: 1 })) });
        }
      };
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const button = name => page.getByRole('button', { name, exact: true });
      const editor = page.getByRole('textbox', { name: 'Message', exact: true });
      const press = locator => phone ? locator.tap() : locator.click();
      const voiceOption = async name => {
        await press(button('Voice Options'));
        await press(page.getByRole('menuitem', { name }));
      };
      const openDraft = () => page.goto(origin + '/create/chat?surface=workspace&attempt=' + randomUUID());
      const send = async () => {
        const since = f.turns.length;
        await press(button('Send Message'));
        try {
          await page.waitForURL(chatUrl);
        } catch (error) {
          console.error('Send errors:', await page.getByRole('alert').allTextContents());
          throw error;
        }
        const id = new URL(page.url()).pathname.split('/').at(-1);
        const [agent] = f.ok(await f.api('GET', '/api/conversations/' + id + '/members'));
        await until(() => f.turns.slice(since).some(turn => turn.agentId === agent.id), 'recorded voice opening delivered', 30_000);
        await f.settled(agent.id);
        const turns = f.turns.slice(since).filter(turn => turn.agentId === agent.id);
        assert.equal(turns.length, 1);
        return { id, turn: turns[0] };
      };
      const emit = (...results) => page.evaluate(events => window.recognizers.at(-1).emit(...events), results);
      const provisional = page.getByRole('status', { name: 'Provisional dictation' });

      const recordVoice = async (text, withoutSpeech = false) => {
        await page.evaluate(value => { window.soundOnly = value; }, withoutSpeech);
        await voiceOption('Record Voice Message');
        await button('Finish Recording').waitFor();
        await page.waitForFunction(() => document.body.innerText.includes('0:01'));
        await press(button('Finish Recording'));
        await page.getByRole('group', { name: 'Voice Message Preview' }).waitFor();
        if (withoutSpeech) {
          await page.getByText(/No transcript was captured/u).waitFor();
        } else {
          const transcript = page.getByRole('textbox', { name: 'Message text' });
          await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(node => node.value === 'Recognized recording.'));
          await transcript.fill(text);
        }
      };

      if (process.env.PONDEROSA_VOICE_ASSISTANT_ONLY || (phone && long)) {
        const { app } = f.ok(await f.api('POST', '/api/branches/assistant', { initialize: true }));
        const prior = (await f.detail(app.agentId, '/api/branches/engine')).runs.map(run => run.id);
        let release;
        const hold = new Promise(resolve => { release = resolve; });
        const replyTail = 'Assistant newest reply marker.';
        f.plans.set(app.agentId, [{ run: async session => {
          await hold;
          const text = Array.from({ length: 35 }, (_, i) => `Reply paragraph ${i}.`).join('\n\n') + '\n\n' + replyTail;
          const result = await session.tool('ponderosa_message', { text });
          assert.ok(result.success, result.text);
        } }]);
        try {
          await page.goto(origin + '/assistant');
          await editor.fill('Typed Assistant voice note.');
          await recordVoice(reviewedText);
          await press(button('Use Recording'));
          await press(button('Send Message'));
          const region = page.locator('.chat-scroll-region');
          const summary = region.locator('summary').filter({ hasText: 'Show Transcript' });
          await summary.waitFor();
          await region.getByText('Typed Assistant voice note.', { exact: true }).waitFor();
          const geometry = () => region.evaluate(node => {
            const bounds = node.getBoundingClientRect();
            const summary = node.querySelector('details > summary');
            const rect = summary.getBoundingClientRect();
            return { top: rect.top - bounds.top, bottom: rect.bottom - bounds.top,
              height: bounds.height, scrollTop: node.scrollTop, gap: node.scrollHeight - node.clientHeight - node.scrollTop };
          });
          const before = await geometry();
          assert.ok(before.gap <= 1 && before.top >= 0 && before.bottom <= before.height, JSON.stringify(before));
          await press(summary);
          const hide = region.locator('summary').filter({ hasText: 'Hide Transcript' });
          await hide.waitFor({ state: 'attached' });
          await region.getByText(reviewedText, { exact: true }).waitFor({ state: 'attached' });
          await region.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const opened = await geometry();
          assert.ok(opened.top >= 0 && opened.bottom <= opened.height && (opened.scrollTop <= 1 || Math.abs(opened.top - before.top) <= 3), JSON.stringify({ before, opened }));
          await press(hide);
          await summary.waitFor();
          const closed = await geometry();
          assert.ok(closed.top >= 0 && closed.bottom <= closed.height, JSON.stringify(closed));
          const latest = button('Scroll to latest');
          await press(latest);
          release();
          await f.settled(app.agentId, prior, '/api/branches/engine');
          await region.getByText(replyTail, { exact: true }).waitFor({ state: 'attached' });
          await page.waitForFunction(() => {
            const node = document.querySelector('.chat-scroll-region');
            return node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
          });
          console.log('Passed Assistant transcript tap, reading position, Hide Transcript, and following the arriving reply (390 px touch)');
        } finally {
          release();
        }
        if (process.env.PONDEROSA_VOICE_ASSISTANT_ONLY) continue;
      }

      const priorTurns = f.turns.length;
      await openDraft();
      await editor.fill('Before after');
      await voiceOption(/^Dictation/u);
      await page.getByText('Listening…', { exact: true }).waitFor();
      await editor.press('Home');
      for (let index = 0; index < 7; index++) await editor.press('ArrowRight');
      await emit(['very', false]);
      await provisional.getByText('very', { exact: true }).waitFor();
      assert.equal(await editor.textContent(), 'Before after');
      await emit(['very very', false]);
      await provisional.getByText('very very', { exact: true }).waitFor();
      await emit(['very very,', true], ['pending', false]);
      await page.waitForFunction(() => document.querySelector('[aria-label="Message"][contenteditable]')?.textContent === 'Before very very, after');
      await emit(['very very,', true], ['latest', false]);
      await provisional.getByText('latest', { exact: true }).waitFor();
      await editor.press('End');
      await page.keyboard.insertText('!');
      await voiceOption(/^Dictation/u);
      await page.getByText('The browser did not finalize the last words. Review the draft before sending.', { exact: true }).waitFor();
      await provisional.waitFor({ state: 'hidden' });
      assert.equal(await editor.textContent(), 'Before very very, after!');
      await voiceOption(/^Dictation/u);
      await page.getByText('Listening…', { exact: true }).waitFor();
      await page.evaluate(() => {
        const previous = window.recognizers.at(-1);
        const handler = previous.onresult;
        window.lateRecognition = () => handler?.({ results: [{ 0: { transcript: 'Must not leak' }, isFinal: true }] });
        previous.emit(['Replacing interim', false]);
      });
      await provisional.waitFor();
      const oldUrl = page.url();
      await page.evaluate(attempt => {
        history.pushState(null, '', '/create/chat?surface=workspace&attempt=' + attempt);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, randomUUID());
      await page.waitForFunction(() => window.recognizers.at(-1).aborted);
      await page.evaluate(() => window.lateRecognition());
      await provisional.waitFor({ state: 'hidden' });
      await editor.waitFor();
      assert.equal(await editor.textContent(), '');
      await page.goto(oldUrl);
      await editor.getByText('Before very very, after!', { exact: true }).waitFor();
      assert.equal(f.turns.length, priorTurns, 'Dictation never sends');
      console.log(`Passed provisional dictation replacement, punctuation, manual edits, pause/resume and navigation (${phone ? 'touch' : 'desktop'})`);

      await openDraft();
      await editor.fill('Separate typed note.');
      await recordVoice(reviewedText, soundOnly);
      const [local] = await Promise.all([
        page.waitForEvent('download'),
        press(page.getByRole('link', { name: 'Save Audio' })),
      ]);
      const original = await readFile(await local.path());
      const fileName = local.suggestedFilename();
      await press(button('Use Recording'));
      await button('Remove ' + fileName).waitFor();
      await page.reload();
      await button('Remove ' + fileName).waitFor();
      const first = await send();
      const firstPacket = JSON.stringify(first.turn.input);
      const firstPaths = runtimeAttachmentPaths(first.turn.input.prompt);
      assert.ok(firstPaths.length || first.turn.input.inputFiles?.length);
      const firstFiles = first.turn.input.inputFiles?.map(file => file.original.localPath) ?? firstPaths;
      assert.equal((await Promise.all(firstFiles.map(file => readFile(file)))).filter(bytes => bytes.equals(original)).length, 1);

      const firstRow = f.ok(await f.api('GET', '/api/conversations/' + first.id)).messages.find(row =>
        row.attachments?.some(attachment => attachment.name === fileName));
      assert.equal(firstRow.attachments[0].voiceTranscript, soundOnly ? '' : reviewedText);
      const message = page.getByRole('article').filter({ has: page.getByRole('group', { name: 'Play ' + fileName, exact: true }) });
      if (long) {
        await message.getByText('Show Transcript', { exact: true }).waitFor();
        await message.getByText('Separate typed note.', { exact: true }).waitFor();
        assert.ok(!(await message.innerText()).includes('Long reviewed transcript starts here.'));
      }
      let documentRoute;
      let releaseRead;
      if (long) {
        assert.match(firstRow.authoredText, /^Message preview \(first 4,000 UTF-8 bytes\):/u);
        assert.ok(firstRow.document?.previewUrl);
        documentRoute = new URL(firstRow.document.previewUrl, origin).href;
        const readHeld = new Promise(resolve => { releaseRead = resolve; });
        await page.route(documentRoute, async route => {
          await readHeld;
          await route.fulfill({ status: 503, json: { error: 'Fixture document unavailable' } });
        });
      } else {
        assert.equal(firstRow.authoredText, authoredText);
      }
      await page.reload();
      await message.waitFor();
      assert.equal(await message.count(), 1);
      if (long) {
        try {
          assert.ok(!(await message.innerText()).includes('Long reviewed transcript starts here.'), 'The bounded preview must stay hidden while the document loads');
          await message.getByText('Loading message…', { exact: true }).waitFor();
        } finally {
          releaseRead();
        }
        await message.getByText('Message text is unavailable.', { exact: true }).waitFor();
        assert.ok(!(await message.innerText()).includes('Long reviewed transcript starts here.'), 'Unavailable documents must not fall back to the bounded preview');
        await page.unroute(documentRoute);
        await press(message.getByRole('button', { name: 'Try again', exact: true }));
        const [fullMessage] = await Promise.all([
          page.waitForEvent('download'),
          press(message.getByRole('link', { name: 'Download full message', exact: true })),
        ]);
        assert.equal(await readFile(await fullMessage.path(), 'utf8'), authoredText);
      }
      await message.getByText(/Separate typed note\./u).waitFor();
      assert.equal(firstPacket.split('Separate typed note.').length, 2);
      if (soundOnly) {
        await message.getByText('No transcript available', { exact: true }).waitFor();
        assert.equal(await message.getByText('Show Transcript', { exact: true }).count(), 0);
      } else {
        if (long) {
          // Long authored text is delivered as a bounded prefix and its canonical artifact reference.
          const fullMessageRef = 'ponderosa://artifact/' + firstRow.document.artifactId;
          assert.ok(first.turn.input.prompt.includes(fullMessageRef));
          assert.ok(first.turn.input.prompt.includes(reviewedText.slice(0, 100)));
        } else {
          assert.equal(firstPacket.split(reviewedText).length, 2);
        }
        const show = message.getByText('Show Transcript', { exact: true });
        await show.waitFor();
        assert.ok(!(await message.innerText()).includes(reviewedText.slice(0, 40)));
        await press(show);
        await message.getByText(reviewedText, { exact: true }).waitFor();
        await press(message.getByText('Hide Transcript', { exact: true }));
        assert.equal(await message.getByText(reviewedText, { exact: true }).count(), 0);
      }
      await press(message.getByRole('button', { name: 'Play Audio', exact: true }));
      await page.waitForFunction(() => document.querySelector('article audio')?.currentTime > 0);
      await press(message.getByRole('button', { name: 'Playback Options', exact: true }));
      const [exported] = await Promise.all([
        page.waitForEvent('download'),
        press(page.getByRole('link', { name: 'Download Audio' })),
      ]);
      assert.equal(exported.suggestedFilename(), fileName);
      assert.deepEqual(await readFile(await exported.path()), original);
      await openDraft();
      await editor.fill('Separate reattachment note.');
      await press(button('Add Attachment Or Capability'));
      await press(page.getByRole('menuitem', { name: /^Files/u }));
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        press(page.getByRole('menuitem', { name: /^Choose files$/iu })),
      ]);
      await chooser.setFiles({ name: fileName, mimeType: 'video/webm', buffer: original });
      const remove = button('Remove ' + fileName);
      await remove.waitFor();
      if (phone) {
        await press(remove);
        await page.locator('.ponderosa-composer').evaluate((node, { fileName, bytes }) => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File([new Uint8Array(bytes)], fileName, { type: 'video/webm;ponderosa-voice-transcript=66616b65' }));
          node.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
        }, { fileName, bytes: [...original] });
        await remove.waitFor();
      }
      const second = await send();
      assert.notEqual(second.id, first.id);
      assert.equal(second.turn.input.inputFiles?.[0]?.original.mediaType, 'audio/webm');
      assert.deepEqual(await readFile(second.turn.input.inputFiles[0].original.localPath), original);
      await page.reload();
      const reattached = page.getByRole('article').filter({ has: page.getByRole('group', { name: 'Play ' + fileName, exact: true }) });
      await reattached.getByText(/Separate reattachment note\./u).waitFor();
      assert.equal(await reattached.getByText(/Show Transcript|No transcript available/u).count(), 0);
      const secondRow = f.ok(await f.api('GET', '/api/conversations/' + second.id)).messages.find(row =>
        row.attachments?.some(attachment => attachment.name === fileName));
      assert.equal(secondRow.attachments[0].voiceTranscript, undefined);
      assert.equal(secondRow.authoredText, 'Separate reattachment note.');
      assert.equal(second.turn.input.prompt.split('Separate reattachment note.').length, 2);
      await button('Play Audio').waitFor();
      await press(button('Play Audio'));
      await page.waitForFunction(() => document.querySelector('audio')?.currentTime > 0);
      console.log(`Passed record, send, playback, download, and video/webm reattach with exact bytes (${phone ? 'touch' : 'desktop'}, ${long ? 'document-backed transcript' : soundOnly ? 'sound only' : 'short transcript'})`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
