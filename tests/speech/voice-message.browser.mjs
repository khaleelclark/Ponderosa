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
  for (const phone of [false, true]) {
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
        await f.settled(agent.id);
        const turns = f.turns.slice(since).filter(turn => turn.agentId === agent.id);
        assert.equal(turns.length, 1);
        return { id, turn: turns[0] };
      };
      const emit = (...results) => page.evaluate(events => window.recognizers.at(-1).emit(...events), results);
      const provisional = page.getByRole('status', { name: 'Provisional dictation' });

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
      assert.equal(f.turns.length, phone ? 2 : 0, 'Dictation never sends');
      console.log(`Passed provisional dictation replacement, punctuation, manual edits, pause/resume and navigation (${phone ? 'touch' : 'desktop'})`);

      await openDraft();
      await editor.fill('Separate typed note.');
      await page.evaluate(noSpeech => { window.soundOnly = noSpeech; }, phone);
      await voiceOption('Record Voice Message');
      await button('Finish Recording').waitFor();
      await page.waitForFunction(() => document.body.innerText.includes('0:01'));
      await press(button('Finish Recording'));
      await page.getByRole('group', { name: 'Voice Message Preview' }).waitFor();
      if (phone) {
        await page.getByText(/No transcript was captured/u).waitFor();
      } else {
        const transcript = page.getByRole('textbox', { name: 'Message text' });
        await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(node => node.value === 'Recognized recording.'));
        await transcript.fill('Reviewed exact transcript.');
      }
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

      await page.reload();
      const message = page.getByRole('article').filter({ has: page.getByRole('group', { name: 'Play ' + fileName, exact: true }) });
      await message.waitFor();
      assert.equal(await message.count(), 1);
      await message.getByText(/Separate typed note\./u).waitFor();
      assert.equal(firstPacket.split('Separate typed note.').length, 2);
      const firstRow = f.ok(await f.api('GET', '/api/conversations/' + first.id)).messages.find(row =>
        row.attachments?.some(attachment => attachment.name === fileName));
      assert.equal(firstRow.attachments[0].voiceTranscript, phone ? '' : 'Reviewed exact transcript.');
      assert.equal(firstRow.authoredText, phone ? 'Separate typed note.' : 'Separate typed note.\n\nReviewed exact transcript.');
      if (phone) {
        await message.getByText('No transcript available', { exact: true }).waitFor();
        assert.equal(await message.getByText('Show Transcript', { exact: true }).count(), 0);
      } else {
        assert.equal(firstPacket.split('Reviewed exact transcript.').length, 2);

        const show = message.getByText('Show Transcript', { exact: true });
        await show.waitFor();
        assert.ok(!(await message.innerText()).includes('Reviewed exact transcript.'));
        await press(show);
        await message.getByText(/Reviewed exact transcript/u).waitFor();
        await press(message.getByText('Hide Transcript', { exact: true }));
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
      console.log(`Passed record, send, playback, download, and video/webm reattach with exact bytes (${phone ? 'touch, sound only' : 'desktop, reviewed transcript'})`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
