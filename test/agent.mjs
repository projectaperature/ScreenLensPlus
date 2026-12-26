import assert from 'node:assert/strict';
import {
  denormalizeActionArgs,
  denormalizeX,
  denormalizeY,
  escapeSendKeysLiteral,
  executeDesktopAction,
  mapActionCoordinates,
  normalizeScrollArgs,
  parseVirtualKeyCodes,
  toSendKeysSyntax,
} from '../electron/desktop-executor.mjs';
import { evaluateAgentAction } from '../electron/agent-safety.mjs';
import { runAgentTask, waitForScreenSettle } from '../electron/agent.mjs';

async function main() {
  let passed = 0;
  const pass = (label) => {
    passed += 1;
    console.log(`PASS [${passed}] ${label}`);
  };

  // 1. Coordinate denormalization & sanitization
  assert.equal(denormalizeX(500, 1920), 960);
  assert.equal(denormalizeY(250, 1080), 270);
  assert.equal(denormalizeX(-20, 1920), 0);
  assert.equal(denormalizeY(1200, 1080), 1080);
  const px = denormalizeActionArgs(
    { x: 500, y: 500, intent: 'Click center', safety_decision: { decision: 'allow' } },
    1920,
    1080,
  );
  assert.equal(px.x, 960);
  assert.equal(px.y, 540);
  assert.equal('safety_decision' in px, false);
  pass('coordinate denormalization and safety_decision stripping');

  // 2. mapActionCoordinates with 125% DPI scaling and multi-monitor origin
  const mapped = mapActionCoordinates(
    { x: 500, y: 500, intent: 'Click second monitor center' },
    {
      pointMapper: (nx, ny) => {
        const localDipX = Math.round((nx / 1000) * 1920);
        const localDipY = Math.round((ny / 1000) * 1080);
        const globalDipX = 1920 + localDipX;
        const globalDipY = localDipY;
        return {
          localDipX,
          localDipY,
          physX: Math.round(globalDipX * 1.25),
          physY: Math.round(globalDipY * 1.25),
        };
      },
    },
  );
  assert.deepEqual(mapped.dipCoords, { x: 960, y: 540 });
  assert.equal(mapped.physArgs.x, 3600); // (1920 + 960) * 1.25
  assert.equal(mapped.physArgs.y, 675);  // 540 * 1.25
  const mappedDrag = mapActionCoordinates(
    { start_x: 100, start_y: 200, end_x: 600, end_y: 700 },
    { screenWidth: 1000, screenHeight: 1000 },
  );
  assert.deepEqual(mappedDrag.dipCoords, { startX: 100, startY: 200, endX: 600, endY: 700 });
  assert.equal(mappedDrag.physArgs.start_x, 100);
  assert.equal(mappedDrag.physArgs.end_y, 700);
  pass('mapActionCoordinates with 125% DPI scaling, multi-monitor origin, and drag');

  // 3. normalizeScrollArgs
  assert.deepEqual(normalizeScrollArgs({ direction: 'down', magnitude_in_pixels: 300 }), { deltaX: 0, deltaY: -360 });
  assert.deepEqual(normalizeScrollArgs({ direction: 'up', magnitude_in_pixels: 50 }), { deltaX: 0, deltaY: 120 });
  assert.deepEqual(normalizeScrollArgs({ direction: 'right', magnitude_in_pixels: 200 }), { deltaX: 240, deltaY: 0 });
  assert.deepEqual(normalizeScrollArgs({ direction: 'left', magnitude_in_pixels: 200 }), { deltaX: -240, deltaY: 0 });
  assert.deepEqual(normalizeScrollArgs({ delta_y: -240 }), { deltaX: 0, deltaY: -240 });
  pass('normalizeScrollArgs for direction/magnitude_in_pixels and legacy delta_y');

  // 4. parseVirtualKeyCodes & SendKeys backward compatibility
  assert.deepEqual(parseVirtualKeyCodes(['Control', 'Shift', 'T']), [
    { vk: 0x11, extended: false },
    { vk: 0x10, extended: false },
    { vk: 0x54, extended: false },
  ]);
  assert.deepEqual(parseVirtualKeyCodes('Meta'), [{ vk: 0x5B, extended: true }]);
  assert.deepEqual(parseVirtualKeyCodes('ArrowDown'), [{ vk: 0x28, extended: true }]);
  assert.deepEqual(parseVirtualKeyCodes('F4'), [{ vk: 0x73, extended: false }]);
  assert.equal(toSendKeysSyntax('Ctrl+Shift+T'), '^+t');
  assert.equal(toSendKeysSyntax('Alt+F4'), '%{F4}');
  assert.equal(toSendKeysSyntax('Enter'), '{ENTER}');
  assert.equal(escapeSendKeysLiteral('a+b(c)%'), 'a{+}b{(}c{)}{%}');
  pass('parseVirtualKeyCodes and SendKeys backward compatibility');

  // 5. Dry-run executor never touches OS & allows new actions
  const dryRes = await executeDesktopAction('click', { x: 100, y: 200 }, { dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  const dryHotkey = await executeDesktopAction('hotkey', { keys: ['Meta'] }, { dryRun: true });
  assert.equal(dryHotkey.ok, true);
  const dryDrag = await executeDesktopAction('drag_and_drop', { start_x: 1, start_y: 2, end_x: 3, end_y: 4 }, { dryRun: true });
  assert.equal(dryDrag.ok, true);
  const badRes = await executeDesktopAction('rm_rf', {}, { dryRun: true });
  assert.equal(badRes.ok, false);
  pass('desktop executor dry-run default and expanded action allowlist');

  // 6. Multi-layer safety gate (including hotkey array)
  const allow = await evaluateAgentAction({
    actionName: 'click',
    arguments: { x: 100, y: 200, intent: 'Open browser tab' },
  });
  assert.equal(allow.decision, 'allow');

  const sendWarn = await evaluateAgentAction({
    actionName: 'click',
    arguments: { intent: 'Click Send email button' },
  });
  assert.equal(sendWarn.decision, 'require_confirmation');

  const keyWarn = await evaluateAgentAction({
    actionName: 'key_combo',
    arguments: { keys: 'Alt+F4', intent: 'Close window' },
  });
  assert.equal(keyWarn.decision, 'require_confirmation');

  const hotkeyArrayWarn = await evaluateAgentAction({
    actionName: 'hotkey',
    arguments: { keys: ['Alt', 'F4'], intent: 'Close app' },
  });
  assert.equal(hotkeyArrayWarn.decision, 'require_confirmation');
  assert.ok(hotkeyArrayWarn.explanation.includes('Alt+F4'));

  const pwWarn = await evaluateAgentAction({
    actionName: 'click',
    arguments: { intent: 'Select entry' },
    activeWindow: 'Bitwarden Vault',
  });
  assert.equal(pwWarn.decision, 'require_confirmation');
  assert.equal(pwWarn.source, 'window_guard');

  const blk = await evaluateAgentAction({
    actionName: 'click',
    arguments: { safety_decision: { decision: 'blocked', explanation: 'Prompt injection' } },
  });
  assert.equal(blk.decision, 'blocked');

  let d2Calls = 0;
  const benignClickD2 = await evaluateAgentAction({
    actionName: 'click',
    arguments: { intent: 'Click final button' },
    useDecisionModel: true,
    decisionRiskThreshold: 0.6,
    decisionClient: {
      decisions: {
        create: async () => {
          d2Calls += 1;
          return { answers: { is_irreversible_or_sensitive: { noul: 0.91, confidence: 0.95 } } };
        },
      },
    },
  });
  assert.equal(benignClickD2.decision, 'allow', 'Benign click must skip gemini-decision-2');
  assert.equal(d2Calls, 0, 'gemini-decision-2 must not be called for benign click');

  const d2 = await evaluateAgentAction({
    actionName: 'type',
    arguments: { intent: 'Enter message body', text: 'hello' },
    useDecisionModel: true,
    decisionRiskThreshold: 0.6,
    decisionClient: {
      decisions: {
        create: async () => {
          d2Calls += 1;
          return {
            answers: { is_irreversible_or_sensitive: { noul: 0.91, confidence: 0.95 } },
          };
        },
      },
    },
  });
  assert.equal(d2Calls, 1, 'gemini-decision-2 must be called for type actions');
  assert.equal(d2.decision, 'require_confirmation');
  assert.equal(d2.source, 'gemini_decision_2');
  pass('multi-layer safety gate (heuristics, hotkey arrays, window guard, Gemini safety, decision-2)');

  // 7. Full Computer Use multi-step loop with cursorController, take_screenshot, resolution, and safety_acknowledgement
  const calls = [];
  const events = [];
  const cursorCalls = [];
  let confirmed = false;

  const fakeCursor = {
    moveTo: (x, y, opts) => cursorCalls.push({ type: 'moveTo', x, y, opts }),
    pulse: (x, y, opts) => cursorCalls.push({ type: 'pulse', x, y, opts }),
    drag: (...args) => cursorCalls.push({ type: 'drag', args }),
    setStatus: (text) => cursorCalls.push({ type: 'status', text }),
    hide: () => cursorCalls.push({ type: 'hide' }),
  };

  const fakeClient = {
    interactions: {
      create: async (args) => {
        calls.push(args);
        if (calls.length === 1) {
          return {
            id: 'int_1',
            output_text: '',
            steps: [
              {
                type: 'function_call',
                id: 'fc_shot',
                name: 'take_screenshot',
                arguments: { intent: 'Check screen first' },
              },
            ],
          };
        }
        if (calls.length === 2) {
          return {
            id: 'int_2',
            output_text: '',
            steps: [
              {
                type: 'function_call',
                id: 'fc_1',
                name: 'click',
                arguments: {
                  x: 500,
                  y: 500,
                  intent: 'Click Send button',
                  safety_decision: {
                    decision: 'require_confirmation',
                    explanation: 'Sending email',
                  },
                },
              },
            ],
          };
        }
        return { id: 'int_3', output_text: 'Email sent!', steps: [] };
      },
    },
  };

  await runAgentTask({
    goal: 'Send the email draft',
    client: fakeClient,
    screenWidth: 1920,
    screenHeight: 1080,
    liveExecution: false,
    thinkingLevel: 'medium',
    resolution: 'high',
    historyMode: 'chained',
    cursorController: fakeCursor,
    requestFrame: async () => ({ data: 'ZmFrZQ==', mimeType: 'image/png' }),
    requestConfirmation: async (info) => {
      assert.equal(info.actionId, 'fc_1');
      confirmed = true;
      return true;
    },
    actionExecutor: async (name, pixelArgs, opts) => {
      assert.equal(name, 'click');
      assert.equal(pixelArgs.x, 960);
      assert.equal(pixelArgs.y, 540);
      assert.equal(opts.dryRun, true);
      return { ok: true, dryRun: true };
    },
    windowTitleFn: async () => 'Mail',
    onEvent: (evt) => events.push(evt),
    isAborted: () => false,
  });

  assert.equal(confirmed, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].generation_config.thinking_level, 'medium');
  assert.equal(calls[0].input[1].resolution, 'high');
  assert.equal(calls[1].previous_interaction_id, 'int_1');
  assert.equal(calls[1].input[0].name, 'take_screenshot');
  assert.equal(calls[1].input[0].result[1].mime_type, 'image/png');
  assert.equal(calls[2].previous_interaction_id, 'int_2');
  assert.equal(calls[2].input[0].type, 'function_result');
  assert.equal(calls[2].input[0].result[1].mime_type, 'image/png');
  assert.equal(calls[2].input[0].result[1].resolution, 'high');
  assert.ok(calls[2].input[0].result[0].text.includes('"safety_acknowledgement":true'));
  assert.ok(cursorCalls.some((c) => c.type === 'moveTo' && c.x === 960 && c.y === 540));
  assert.ok(cursorCalls.some((c) => c.type === 'pulse' && c.x === 960 && c.y === 540));
  assert.ok(cursorCalls.some((c) => c.type === 'hide'));
  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'Email sent!'));
  assert.equal(events.filter((e) => e.type === 'timing').length, 3, 'One timing event per step');
  pass('full Computer Use chained loop with cursorController, take_screenshot, resolution, timing, and safety_acknowledgement');

  // 7b. Stateless mode (default): no previous_interaction_id, single screenshot, compact action log, low thinking & medium resolution defaults
  const statelessCalls = [];
  const statelessEvents = [];
  const statelessClient = {
    interactions: {
      create: async (args) => {
        statelessCalls.push(args);
        if (statelessCalls.length === 1) {
          return {
            id: 's_1',
            output_text: '',
            steps: [
              {
                type: 'function_call',
                id: 'sfc_1',
                name: 'click',
                arguments: { x: 250, y: 750, intent: 'Click Discord icon' },
              },
            ],
          };
        }
        return { id: 's_2', output_text: 'Opened Discord.', steps: [] };
      },
    },
  };

  await runAgentTask({
    goal: 'Open Discord',
    client: statelessClient,
    screenWidth: 1920,
    screenHeight: 1080,
    liveExecution: false,
    requestFrame: async () => ({ data: 'ZmFrZQ==', mimeType: 'image/png' }),
    requestConfirmation: async () => true,
    actionExecutor: async () => ({ ok: true, dryRun: true }),
    windowTitleFn: async () => (statelessCalls.length === 0 ? 'Desktop' : 'Discord'),
    onEvent: (evt) => statelessEvents.push(evt),
    isAborted: () => false,
  });

  assert.equal(statelessCalls.length, 2);
  assert.equal(statelessCalls[0].generation_config.thinking_level, 'low', 'Default thinking must be low');
  assert.equal(statelessCalls[0].input[1].resolution, 'medium', 'Default resolution must be medium');
  assert.equal(statelessCalls[1].previous_interaction_id, undefined, 'Stateless mode must not chain previous_interaction_id');
  const s1Images = statelessCalls[1].input.filter((part) => part.type === 'image');
  assert.equal(s1Images.length, 1, 'Stateless mode must attach exactly one screenshot per step');
  assert.equal(s1Images[0].mime_type, 'image/png');
  const s1Text = statelessCalls[1].input.find((part) => part.type === 'text')?.text || '';
  assert.ok(s1Text.includes('Step 1: click (480,810) "Click Discord icon"'), `Expected Step 1 log line, got:\n${s1Text}`);
  assert.ok(s1Text.includes('[dry-run]'), 'Expected [dry-run] tag in stateless log');
  assert.equal(statelessEvents.filter((e) => e.type === 'timing').length, 2, 'Expected 1 timing event per step');
  for (const t of statelessEvents.filter((e) => e.type === 'timing')) {
    assert.equal(typeof t.captureMs, 'number');
    assert.equal(typeof t.modelMs, 'number');
    assert.equal(typeof t.execMs, 'number');
    assert.equal(typeof t.settleMs, 'number');
    assert.equal(typeof t.totalMs, 'number');
  }
  pass('stateless mode defaults (low thinking, medium res, single image, action log, timing)');

  // 7c. Adaptive settle: identical probe frames settle fast; changing frames stop at maxMs
  let sameCalls = 0;
  const sameStart = performance.now();
  const sameRes = await waitForScreenSettle({
    minMs: 80,
    maxMs: 700,
    pollIntervalMs: 100,
    requestFrame: async (opts) => {
      assert.equal(opts?.purpose, 'probe');
      sameCalls += 1;
      return { data: 'c3RhdGlj', mimeType: 'image/jpeg' };
    },
  });
  const sameElapsed = performance.now() - sameStart;
  assert.equal(sameRes.settled, true, 'Identical frames must mark settled');
  assert.equal(sameCalls, 2, 'Two identical probes should settle');
  assert.ok(sameElapsed < 450, `Expected fast settle (<450ms), got ${Math.round(sameElapsed)}ms`);

  let changingIdx = 0;
  const changingStart = performance.now();
  const changingRes = await waitForScreenSettle({
    minMs: 40,
    maxMs: 260,
    pollIntervalMs: 70,
    requestFrame: async () => {
      changingIdx += 1;
      return { data: `ZnJhbWVfJHtjaGFuZ2luZ0lkeH0_${changingIdx}`, mimeType: 'image/jpeg' };
    },
  });
  const changingElapsed = performance.now() - changingStart;
  assert.equal(changingRes.settled, false, 'Continuously changing frames must stop at maxMs');
  assert.ok(changingElapsed >= 240, `Expected wait until maxMs (~260ms), got ${Math.round(changingElapsed)}ms`);
  assert.ok(changingElapsed < 600, `Expected bounded wait (<600ms), got ${Math.round(changingElapsed)}ms`);
  pass('adaptive waitForScreenSettle settles early on static screen and caps at maxMs');

  // 7d. Decision model skipped for routine click/scroll, called for confirm-verb click & hotkey
  let gateCalls = 0;
  const mockDecisionClient = {
    decisions: {
      create: async () => {
        gateCalls += 1;
        return { answers: { is_irreversible_or_sensitive: { noul: 0.1 } } };
      },
    },
  };
  await evaluateAgentAction({
    actionName: 'scroll',
    arguments: { direction: 'down', intent: 'Scroll down page' },
    useDecisionModel: true,
    decisionClient: mockDecisionClient,
  });
  assert.equal(gateCalls, 0, 'Scroll must skip decision model');
  await evaluateAgentAction({
    actionName: 'click',
    arguments: { intent: 'Confirm settings change' },
    useDecisionModel: true,
    decisionClient: mockDecisionClient,
  });
  assert.equal(gateCalls, 1, 'Click with confirm verb must invoke decision model');
  await evaluateAgentAction({
    actionName: 'hotkey',
    arguments: { keys: ['Ctrl', 'Enter'], intent: 'Run cell' },
    useDecisionModel: true,
    decisionClient: mockDecisionClient,
  });
  assert.equal(gateCalls, 2, 'Hotkey must invoke decision model');
  pass('decision model gated off routine path and active for type/hotkey/risky verbs');

  // 8. Duplicate-click anti-loop blocker
  let dupExecCount = 0;
  const dupEvents = [];
  const dupCalls = [];
  const dupClient = {
    interactions: {
      create: async (args) => {
        dupCalls.push(args);
        return {
          id: `dup_${dupCalls.length}`,
          output_text: '',
          steps: [
            {
              type: 'function_call',
              id: `fc_dup_${dupCalls.length}`,
              name: 'click',
              arguments: { x: 500, y: 500, intent: 'Open app icon' },
            },
          ],
        };
      },
    },
  };

  await runAgentTask({
    goal: 'Open Discord',
    client: dupClient,
    screenWidth: 1920,
    screenHeight: 1080,
    liveExecution: false,
    requestFrame: async () => ({ data: 'c2FtZV9mcmFtZQ==', mimeType: 'image/png' }),
    requestConfirmation: async () => true,
    actionExecutor: async () => {
      dupExecCount += 1;
      return { ok: true, dryRun: true };
    },
    windowTitleFn: async () => 'Desktop',
    onEvent: (evt) => dupEvents.push(evt),
    isAborted: () => false,
  });

  assert.equal(dupExecCount, 1, 'Duplicate click at same spot must only execute once');
  assert.equal(dupCalls.length, 3, 'Loop must hard-stop on 2nd duplicate attempt');
  assert.ok(dupEvents.some((e) => e.type === 'action_log' && e.status === 'skipped'));
  assert.ok(
    dupEvents.some((e) => e.type === 'status' && e.state === 'stopped' && /repeating/i.test(e.detail)),
  );
  pass('duplicate-click anti-loop blocker stops blind retries');

  // 9. Immediate AbortController cancellation
  const ac = new AbortController();
  let hideCalledOnAbort = false;
  const abortEvents = [];
  const abortClient = {
    interactions: {
      create: async (_args, opts) => new Promise((_resolve, reject) => {
        const signal = opts?.signal;
        assert.ok(signal, 'interactions.create must receive AbortSignal');
        if (signal.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
          return;
        }
        signal.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }),
    },
  };

  const t0 = Date.now();
  const taskPromise = runAgentTask({
    goal: 'Do something slow',
    client: abortClient,
    abortSignal: ac.signal,
    cursorController: {
      hide: () => { hideCalledOnAbort = true; },
    },
    requestFrame: async () => ({ data: 'ZmFrZQ==', mimeType: 'image/png' }),
    requestConfirmation: async () => true,
    actionExecutor: async () => ({ ok: true }),
    windowTitleFn: async () => 'Desktop',
    onEvent: (evt) => abortEvents.push(evt),
    isAborted: () => ac.signal.aborted,
  });

  setTimeout(() => ac.abort(), 30);
  await taskPromise;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `Expected immediate abort (<1s), got ${elapsed}ms`);
  assert.equal(hideCalledOnAbort, true, 'cursorController.hide() must run on abort');
  assert.ok(abortEvents.some((e) => e.type === 'status' && e.state === 'stopped'));
  assert.ok(!abortEvents.some((e) => e.type === 'error'), 'Abort must not emit error event');
  pass('immediate AbortController cancellation cleans up cursor and emits stopped');

  console.log(`\nALL ${passed} SCREENLENS+ AGENT TESTS PASSED`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
