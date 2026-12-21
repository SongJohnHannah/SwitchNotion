import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { clientForPlatform } from './helpers/client-platform.mjs';

const entries = [
  ['availability', '34706-bcecd15ad9314347.js', 'workspaceRestriction:y', 'workspaceRestriction:undefined'],
  ['attachments', '51103-64bd938b93b1e7bf.js', 'processAgentAttachment', 'processAgentAttachmentChanged'],
  ['autofill', '57590-c5d2b22f95efd06c.js', 'triggerLiteAgentAutofill', 'triggerLiteAgentAutofillChanged'],
  ['audio', '17521-4487fca4b7b073b8.js', 'maxReconnectDelayMs', 'changedReconnectDelayMs'],
  ['connection', '17048-6189e2c8d131bf68.js', 'getAudioProcessorAuthToken', 'changedAuthToken'],
  ['recording', '58970-2e76db2b48755a17.js', 'this.deadlineAtMs=e.clock.now()+12e3', 'this.deadlineAtMs=e.clock.now()+120e3'],
  ['selection', '25894-458c95b804c22c85.js', 'e=>e.AgentServiceWriterPopup', 'e=>e.ChangedPopup'],
  ['selection', 'AgentServiceWriterPopup-aaf40fa86d206e3b.js', 'i(611983).A', 'i(611983).Changed']
];
const options = { localSpeechEnabled: true, audioEndpoint: 'http://127.0.0.1:32123', inputMode: 'microphone' };

for (const platform of ['win32', 'darwin']) for (const [kind, asset, anchor, replacement] of entries) {
  const file = new URL('../research/.public-assets/' + asset, import.meta.url);
  test(`${platform} production dispatch supports the current ${kind} script and rejects changed behavior`,
    fs.existsSync(file) ? {} : { skip: 'Official public client fixture is not distributed.' }, async () => {
      const source = fs.readFileSync(file, 'utf8'), client = clientForPlatform(platform);
      const result = await client.adaptResponse(new Response(source), asset, { ...options, prepare() {
        assert.ok(['audio', 'recording', 'connection'].includes(kind), 'Unrelated UI must not prepare speech');
      } });
      assert.ok(result); assert.ok(result.kinds.includes(kind));
      const patched = await result.response.text(); new vm.Script(patched);
      assert.notEqual(patched, source);
      if (kind === 'connection') assert.match(patched, /x-notion-switch-speech-client/);
      if (kind === 'audio') assert.ok(patched.includes(options.audioEndpoint));
      if (kind === 'recording') {
        assert.match(patched, /includeSystemAudio:!1/); assert.match(patched, /stopDictationAfterLocalFlush/);
        assert.ok(patched.includes(anchor), 'Preserve the finite native stop deadline');
      }
      if (['audio', 'connection', 'recording'].includes(kind))
        assert.equal(client.adaptClient(source, asset, { localSpeechEnabled: false }), source);
      assert.ok(source.includes(anchor), 'Mutation probe must reach the native behavior');
      const changed = new Response(source.replace(anchor, replacement));
      await assert.rejects(client.adaptResponse(changed, asset, options), /Unreviewed|Changed .*speech|Changed selection popup/);
      assert.equal(await changed.text(), source.replace(anchor, replacement));
    });
}

test('current frontend adaptations have identical output on Win and Mac', async t => {
  const windows = clientForPlatform('win32'), mac = clientForPlatform('darwin');
  for (const [, asset] of entries) {
    const file = new URL('../research/.public-assets/' + asset, import.meta.url);
    await t.test(asset, fs.existsSync(file) ? {} : { skip: 'Official public client fixture is not distributed.' }, async () => {
      const source = fs.readFileSync(file, 'utf8');
      const left = await windows.adaptResponse(new Response(source), asset, options);
      const right = await mac.adaptResponse(new Response(source), asset, options);
      assert.deepEqual(left.kinds, right.kinds); assert.equal(await left.response.text(), await right.response.text());
    });
  }
});
