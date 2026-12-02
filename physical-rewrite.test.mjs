import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the packaged client handlers without mounting DSH or touching a real session.
const client = readFileSync(new URL('./lib/client.js', import.meta.url), 'utf8');
function section(start, end) {
  const first = client.indexOf(start);
  assert.notEqual(first, -1, `missing ${start}`);
  const last = client.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `missing ${end}`);
  return client.slice(first, last);
}
const helpers = section('    function rewritePromptTarget(', '    function showRewriteNotice(');
const handlers = section('      async function doRecallThenSend(', '      React.useEffect(function () {\n        if (!active')
  + '\n' + section('      async function confirmEdit(', '      function onBubbleClick(');

function setup(response, options = {}) {
  const { status = 200, id = 'durable-user-id', bindingId = 'session-a', refresh = 'replace' } = options;
  const calls = [];
  const errors = [];
  let pending = null;
  let draft = 'draft';
  let sessionState = options.cold ? 'cold' : 'open';
  let sourceWindow = { revision: 1, entries: [{ event: { type: 'user/message', data: { id } } }] };
  const target = { type: 'recall', targetTurn: 3, targetSeq: 11, targetPromptId: id, draftText: 'draft' };
  pending = target;
  const eventSource = { getSnapshot: () => sourceWindow };
  function publish() {
    if (refresh === 'error') { sessionState = 'error'; return; }
    sessionState = 'open';
    if (refresh !== 'no-change') sourceWindow = { revision: 2, entries: [{ event: { type: 'user/message', data: { id: refresh === 'still-old' ? id : 'new-prompt' } } }] };
  }
  const session = {
    async resync() { assert.equal(this, session); calls.push(['resync']); publish(); },
    async open() { assert.equal(this, session); calls.push(['open']); publish(); },
    getSnapshot: () => ({ openState: sessionState }),
  };
  const forbidden = () => assert.fail('must not switch, fork, select a model or refresh the whole app');
  let binding = { sessionId: bindingId, session, eventSource };
  const ctxSessions = { binding: () => binding, fork: forbidden, refresh: forbidden };
  const recallScope = { mounted: true };
  const inputActions = {
    setDraft: forbidden,
    addImages: forbidden,
    submit: () => { calls.push(['submit']); return options.submitResult; },
  };
  const context = {
    props: { sessionId: 'session-a', ctxSessions, inputActions, openSession: forbidden, modelSel: { apply: forbidden, capture: forbidden } },
    recallScope, barRef: {}, sendingRef: {}, setPrimaryButtonSendingState() {}, readCurrentComposerText: () => draft,
    log() {}, L: { errGeneric: 'error', recallNeedsReview: 'review', rewriteRefreshFailed: 'refresh-failed', rewriteOutcomeUnknown: 'unknown', rewriteNeedsReopen: 'reopen', rewriteReplayUnconfirmed: 'replay-unconfirmed' },
    showRecallError: x => errors.push(x), showRewriteNotice: x => errors.push(x),
    latestInputImageIds: ['image-a'], readPending: () => pending,
    writePending: (sid, value) => { pending = value; calls.push(['pending', sid, value]); },
    editInFlight: { current: false }, editText: 'edit', sessionId: 'session-a', myKey: 'node-a', data: { seq: 11, messageId: id },
    node: { location: { turn: { turn: 3 } } }, setEditing: x => calls.push(['editing', x]),
    stagedBottomImageIdsRef: { current: [] }, setOpError: x => errors.push(x), setTimeout() {},
    crypto: { randomUUID: () => '11111111-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
    fetch: async (url, opts) => {
      calls.push(['fetch', url, JSON.parse(opts.body)]);
      if (options.superseded) pending = { type: 'recall' };
      if (options.changedDraft) draft = 'changed abroad';
      if (options.unmounted) recallScope.mounted = false;
      if (options.replacedBinding) binding = { ...binding, session: { ...session, resync: async () => { calls.push(['resync-new']); publish(); } } };
      if (options.networkFailure) throw new Error('connection closed');
      return { ok: status >= 200 && status < 300, status, json: async () => {
        if (options.malformed) throw new SyntaxError('missing body');
        return response;
      } };
    },
  };
  const ops = runInNewContext(`${helpers}\n${handlers}\n({ doRecallThenSend, confirmEdit, getFence: () => uncertainPhysicalRewrites.get(physicalRewriteKey('session-a', data.messageId)) })`, context);
  return { ...ops, target, calls, errors, getWindow: () => sourceWindow };
}

const committed = { ok: true, value: { physical: { ok: true }, replayMessageId: 'replay-id' } };
const editCommitted = { ok: true, value: { deletion: { physical: { ok: true } }, replayMessageId: 'replay-id' } };

test('recall verifies the same-session replacement window before one composer submit', async () => {
  const er = setup(committed);
  await er.doRecallThenSend(er.target);
  assert.deepEqual(er.calls, [
    ['fetch', '/dsh-turns-del/physical/turn', { sessionId: 'session-a', turn: 3, physicalOnly: true, promptSeq: 11, promptId: 'durable-user-id' }],
    ['resync'], ['pending', 'session-a', null], ['submit'],
  ]);
  assert.deepEqual(er.getWindow().entries.map(x => x.event.data.id), ['new-prompt']);
});

test('edit accepts committed or idempotent acknowledgement without a second submit', async () => {
  for (const ack of [editCommitted, committed]) {
    const er = setup(ack);
    await er.confirmEdit();
    assert.deepEqual(er.calls, [
      ['editing', false],
      ['fetch', '/dsh-turns-del-edit-regenerate/physical/turn', { sessionId: 'session-a', turn: 3, operationId: '11111111aaaaaaaaaaaaaaaaaaaaaaaa', text: 'edit', physicalOnly: true, promptSeq: 11, promptId: 'durable-user-id' }],
      ['resync'],
    ]);
    assert.deepEqual(er.getWindow().entries.map(x => x.event.data.id), ['new-prompt']);
  }
});

test('cold retained session opens instead of trying an inert resync', async () => {
  const er = setup(editCommitted, { cold: true });
  await er.confirmEdit();
  assert.equal(er.calls.at(-1)[0], 'open');
});

test('no legacy call or replay on unsupported route, legacy success, or failed physical acknowledgement', async () => {
  for (const [status, body] of [[404, null], [200, { ok: true }], [200, { ok: true, value: { physical: { ok: false } } }], [500, committed]]) {
    const er = setup(body, { status });
    await er.doRecallThenSend(er.target);
    await er.confirmEdit();
    assert.equal(er.calls.filter(([label]) => label === 'fetch').length, 1);
    assert.ok(!er.calls.some(([label]) => ['submit', 'resync', 'pending'].includes(label)));
    assert.deepEqual(er.errors, ['unknown', 'unknown']);
  }
});

test('missing durable identity prevents mutation; wrong binding prevents recall mutation', async () => {
  const er = setup(committed, { id: '' });
  await er.doRecallThenSend(er.target);
  await er.confirmEdit();
  assert.ok(!er.calls.some(([label]) => ['fetch', 'submit', 'resync'].includes(label)));
  const wrong = setup(committed, { bindingId: 'session-b' });
  await wrong.doRecallThenSend(wrong.target);
  assert.deepEqual(wrong.calls, []);
});

test('failed or unchanged refresh reports physical commit and neither retries nor submits', async () => {
  for (const refresh of ['error', 'no-change', 'still-old']) {
    const recall = setup(committed, { refresh });
    await recall.doRecallThenSend(recall.target);
    assert.deepEqual(recall.calls.map(([kind]) => kind), ['fetch', 'resync', 'pending']);
    assert.deepEqual(recall.errors, ['review']);
    const edited = setup(editCommitted, { refresh });
    await edited.confirmEdit();
    assert.deepEqual(edited.calls.map(([kind]) => kind), ['editing', 'fetch', 'resync']);
    assert.deepEqual(edited.errors, ['refresh-failed']);
  }
});

test('recall never replays a superseded, changed, switched, or unmounted draft', async () => {
  for (const key of ['superseded', 'changedDraft', 'unmounted', 'replacedBinding']) {
    const er = setup(committed, { [key]: true });
    await er.doRecallThenSend(er.target);
    assert.equal(er.calls.filter(([kind]) => kind === 'resync' || kind === 'resync-new').length, 1);
    assert.ok(!er.calls.some(([kind]) => kind === 'submit'));
  }
});

test('concurrent confirmations issue only one request per handler', async () => {
  const recall = setup(committed);
  await Promise.all([recall.doRecallThenSend(recall.target), recall.doRecallThenSend(recall.target)]);
  assert.equal(recall.calls.filter(([kind]) => kind === 'fetch').length, 1);
  const edit = setup(editCommitted);
  await Promise.all([edit.confirmEdit(), edit.confirmEdit()]);
  assert.equal(edit.calls.filter(([kind]) => kind === 'fetch').length, 1);
});

test('uncertain edit response preserves its operation ID and blocks both rewrite entry points', async () => {
  const cases = [
    [null, { networkFailure: true }, 'unknown'],
    [null, { malformed: true }, 'unknown'],
    [{ ok: true, value: { deletion: { physical: { ok: true } } } }, {}, 'unknown'],
    [{ ok: false, error: { code: 'DELETE_FAILED' } }, { status: 500 }, 'unknown'],
    [{ ok: false, error: { code: 'PHYSICAL_COMMITTED_REFRESH_REQUIRED', fileWritten: true } }, { status: 500 }, 'reopen'],
    [{ ok: false, error: { code: 'PHYSICAL_COMMITTED_REPLAY_UNCONFIRMED', fileWritten: true } }, { status: 500 }, 'replay-unconfirmed'],
  ];
  for (const [body, options, notice] of cases) {
    const er = setup(body, options);
    await er.confirmEdit();
    await er.confirmEdit();
    await er.doRecallThenSend(er.target);
    assert.equal(er.calls.filter(([kind]) => kind === 'fetch').length, 1);
    assert.deepEqual(er.errors, [notice, notice, notice]);
    assert.equal(er.getFence().operationId, '11111111aaaaaaaaaaaaaaaaaaaaaaaa');
    assert.ok(!er.calls.some(([kind]) => kind === 'resync' || kind === 'submit'));
  }
});

test('a definite refusal keeps the draft and allows another explicit confirmation', async () => {
  const er = setup({ ok: false, error: { code: 'AGENT_BUSY' } }, { status: 423 });
  await er.confirmEdit();
  await er.confirmEdit();
  assert.equal(er.calls.filter(([kind]) => kind === 'fetch').length, 2);
  assert.equal(er.getFence(), undefined);
  assert.deepEqual(er.errors, ['error', 'error']);
});

test('explicit composer rejection is not treated as a confirmed resend', async () => {
  for (const submitResult of [false, { ok: false }]) {
    const er = setup(committed, { submitResult });
    await er.doRecallThenSend(er.target);
    assert.deepEqual(er.errors, ['review']);
    assert.equal(er.calls.filter(([kind]) => kind === 'submit').length, 1);
  }
});
