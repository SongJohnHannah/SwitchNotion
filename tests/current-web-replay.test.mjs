import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Script } from 'node:vm';
import { adaptResponse } from '../src/compat/response.cjs';
import { summaryMessages } from '../src/meeting-summary-instructions.cjs';

test('meeting summary keeps ownership specific to the stated action', () => {
  const [system] = summaryMessages('', {}, { transcript: '开发已完成。小林下周二复核。' }, { text: '' });
  assert.match(system.content, /不得把复核人推断为开发者/);
});

for (const [asset, kind, anchor] of [
  ['34706-bcecd15ad9314347.js', 'availability', 'isOverrideAllowed'],
  ['25894-458c95b804c22c85.js', 'selection', 'e=>e.AgentServiceWriterPopup'],
  ['AgentServiceWriterPopup-aaf40fa86d206e3b.js', 'selection', 'i(611983).A'],
  ['17521-4487fca4b7b073b8.js', 'audio', 'maxReconnectDelayMs'],
  ['91814-6a158cabb5a25d49.js', 'recording', 'this.deadlineAtMs=e.clock.now()+12e3'],
  ['58970-2e76db2b48755a17.js', 'recording', 'base64Audio:await d([new Float32Array(e)])'],
  ['58970-2e76db2b48755a17.js', 'recording', 'c9:()=>l'],
  ['17048-6189e2c8d131bf68.js', 'connection', 'getAudioProcessorAuthToken'],
  ['17048-69be5ded543ba2a4.js', 'connection', 'getAudioProcessorAuthToken'],
  ['51103-64bd938b93b1e7bf.js', 'attachments', 'processAgentAttachment'],
  ['57590-c5d2b22f95efd06c.js', 'autofill', 'triggerLiteAgentAutofill']
]) {
  const file = 'research/.public-assets/' + asset;
  test('reviewed desktop chunk ' + asset, { skip: !fs.existsSync(file) && 'public fixture not cached' }, async () => {
    const source = fs.readFileSync(file, 'utf8');
    const options = { localSpeechEnabled: true, audioEndpoint: 'http://127.0.0.1:32123' };
    const result = await adaptResponse(new Response(source), asset, options);
    assert.ok(result.kinds.includes(kind));
    const output = await result.response.text();
    assert.ok(output !== source);
    new Script(output);
    const changed = source.replaceAll(anchor, anchor + 'Changed');
    await assert.rejects(adaptResponse(new Response(changed), asset, options));
  });
}
