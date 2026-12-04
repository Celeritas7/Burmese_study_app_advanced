import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionPresentation } from '../js/session-presentation.mjs';
test('late render cannot reveal held data and reopening does not erase local drafts', () => {
  const content = { innerHTML: '<textarea>unsent note</textarea>' }, hold = {}, settings = {}, body = { dataset: {} };
  const view = createSessionPresentation({ content, hold, settings, body });
  view.set(true, true);
  assert.equal(content.hidden, true); assert.equal(content.inert, true);
  assert.equal(settings.hidden, false); assert.equal(body.dataset.technicalHeld, 'true');
  content.innerHTML = '<textarea>unsent note</textarea><p>late private response</p>';
  assert.equal(content.hidden, true);
  view.set(false);
  assert.equal(content.hidden, false); assert.equal(content.inert, false);
  assert.match(content.innerHTML, /unsent note/);
  assert.equal(settings.hidden, true); assert.equal(hold.hidden, true);
});
