import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { sendChat, recoverChatReply } from '../src/gemini/browser/chat.js';
import { createReceipt } from '../src/gemini/browser/receipt.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';

const email = 'fixture@example.invalid';
const account = {
  id: 'fixture', browser: 'fixture', enabled: true,
  identity: createHash('sha256').update(email).digest('hex'),
  verified: { 'gemini.chat': ['new', 'continue'] },
};
const input = { operation: 'new', requestId: 'original', prompt: 'question' };

function fixture() {
  const questions = [];
  const answers = [];
  const events = [];
  const state = {};
  const visible = props => ({ checkVisibility: () => true, getClientRects: () => [{}], ...props });
  function page(path) {
    const location = { origin: 'https://gemini.google.com', pathname: path };
    const editor = visible({ innerText: '', focus() {}, closest: () => area });
    const mode = visible({ innerText: 'Auto' });
    const area = { querySelectorAll: () => [button], contains: x => x === editor };
    const button = visible({
      ariaLabel: 'Send',
      closest: selector => selector.startsWith('input-area') ? area : null,
      contains: x => x === button,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      click() {
        events.push('click');
        questions.push(visible({
          innerText: editor.innerText, querySelectorAll: () => [], compareDocumentPosition: () => 4,
        }));
        const body = visible({ innerText: 'answer ' + questions.length });
        answers.push(visible({
          closest: () => null, getAttribute: () => null,
          querySelectorAll: selector => selector === 'message-content .markdown' ? [body]
            : selector === 'button' ? [{ ariaLabel: 'Copy', closest: () => null }] : [],
        }));
        location.pathname = '/app/remote';
        editor.innerText = '';
      },
    });
    const document = {
      querySelectorAll(selector) {
        if (selector.startsWith('a[href')) return [visible({ ariaLabel: 'Google Account (' + email + ')' })];
        if (selector.startsWith('rich-textarea')) return [editor];
        if (selector.startsWith('button[data-test-id')) return [mode];
        if (selector === 'user-query') return questions;
        if (selector.startsWith('model-response')) return answers;
        return [];
      },
      execCommand(_command, _arg, prompt) { editor.innerText = prompt; return true; },
      elementFromPoint: () => button,
    };
    return {
      path,
      async evaluate(expression, signal, beforeDispatch, phase) {
        signal.throwIfAborted();
        events.push(phase);
        beforeDispatch?.();
        if (state.denied === phase) throw new BrowserPermissionError(phase, 'evaluate');
        if (state.disconnect && phase === 'reply') throw Error('connection lost');
        return runInNewContext(expression, { document, location, crypto, TextEncoder,
          Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
      },
    };
  }
  return { session: { async page(path) { return page(path); } }, page, events, state };
}

function receiptFor(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-chat-fixture-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return () => createReceipt(home, 'local-task');
}

test('lost reply recovers from the durable remote binding with read-only operations', async t => {
  const f = fixture();
  const receipt = receiptFor(t);
  const signal = AbortSignal.timeout(12000);
  f.state.disconnect = true;
  await assert.rejects(sendChat(f.session, f.page('/app'), account, input, 'Auto', Date.now() + 10000,
    signal, () => receipt().begin(), () => f.events.push('authorize'), id => receipt().bind(id)), /connection lost/);
  assert.equal(receipt().read().externalConversationId, 'remote');
  assert.throws(() => receipt().begin());
  assert.throws(() => receipt().bind('different'));
  receipt().bind('remote');
  f.state.disconnect = false;
  const recovered = await recoverChatReply(f.session, account, input, 'Auto', receipt().read(), signal);
  assert.equal(recovered.text, 'answer 1');
  const follow = {
    ...input, operation: 'continue', requestId: 'second', conversationId: 'mapped',
    externalConversationId: recovered.externalConversationId, expectedTurnId: recovered.turnId, prompt: 'follow',
  };
  const second = await sendChat(f.session, f.page('/app'), account, follow, 'Auto', Date.now() + 10000,
    signal, () => f.events.push('attempt'), () => f.events.push('authorize'));
  assert.equal(second.text, 'answer 2');
  assert.equal(second.externalConversationId, recovered.externalConversationId);
  assert.notEqual(second.turnId, recovered.turnId);
  assert.equal(f.events.filter(e => e === 'click').length, 2);
  await assert.rejects(recoverChatReply(f.session, account, input, 'Auto', receipt().read(), signal), /does not match/);
});

test('permission rejection after attempt never dispatches a second operation', async t => {
  const f = fixture();
  const receipt = receiptFor(t);
  f.state.denied = 'submit';
  await assert.rejects(sendChat(f.session, f.page('/app'), account, input, 'Auto', Date.now() + 10000,
    AbortSignal.timeout(12000), () => receipt().begin(), () => f.events.push('authorize'), id => receipt().bind(id)),
  { code: 'permission_denied', phase: 'submit', action: 'evaluate' });
  assert.equal(receipt().read().externalConversationId, null);
  assert.deepEqual(f.events, ['compose', 'check-submit', 'submit', 'authorize']);
  await assert.rejects(recoverChatReply(f.session, account, input, 'Auto', receipt().read(),
    AbortSignal.timeout(1000)), /Missing or mismatched/);
});
