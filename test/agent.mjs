import assert from 'node:assert/strict';
import {
  denormalizeActionArgs,
  denormalizeX,
  denormalizeY,
  escapeSendKeysLiteral,
  executeDesktopAction,
  toSendKeysSyntax,
} from '../electron/desktop-executor.mjs';
import { evaluateAgentAction } from '../electron/agent-safety.mjs';
import { runAgentTask } from '../electron/agent.mjs';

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

  // 2. SendKeys escaping & combo mapping
  assert.equal(toSendKeysSyntax('Ctrl+Shift+T'), '^+t');
  assert.equal(toSendKeysSyntax('Alt+F4'), '%{F4}');
  assert.equal(toSendKeysSyntax('Enter'), '{ENTER}');
  assert.equal(escapeSendKeysLiteral('a+b(c)%'), 'a{+}b{(}c{)}{%}');
  pass('SendKeys shortcut mapping and literal escaping');

  // 3. Dry-run executor never touches OS
  const dryRes = await executeDesktopAction('click', { x: 100, y: 200 }, { dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  const badRes = await executeDesktopAction('rm_rf', {}, { dryRun: true });
  assert.equal(badRes.ok, false);
  pass('desktop executor dry-run default and action allowlist');

  // 4. Multi-layer safety gate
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

  const d2 = await evaluateAgentAction({
    actionName: 'click',
    arguments: { intent: 'Click final button' },
    useDecisionModel: true,
    decisionRiskThreshold: 0.6,
    decisionClient: {
      decisions: {
        create: async () => ({
          answers: { is_irreversible_or_sensitive: { noul: 0.91, confidence: 0.95 } },
        }),
      },
    },
  });
  assert.equal(d2.decision, 'require_confirmation');
  assert.equal(d2.source, 'gemini_decision_2');
  pass('multi-layer safety gate (heuristics, window guard, Gemini safety, decision-2)');

  // 5. Full Computer Use multi-step loop with safety_acknowledgement
  const calls = [];
  const events = [];
  let confirmed = false;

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
        return { id: 'int_2', output_text: 'Email sent!', steps: [] };
      },
    },
  };

  await runAgentTask({
    goal: 'Send the email draft',
    client: fakeClient,
    screenWidth: 1920,
    screenHeight: 1080,
    liveExecution: false,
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
  assert.equal(calls.length, 2);
  assert.equal(calls[1].previous_interaction_id, 'int_1');
  assert.equal(calls[1].input[0].type, 'function_result');
  assert.equal(calls[1].input[0].result[1].mime_type, 'image/png');
  assert.ok(calls[1].input[0].result[0].text.includes('"safety_acknowledgement":true'));
  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'Email sent!'));
  pass('full Computer Use loop with confirmation and safety_acknowledgement');

  console.log(`\nALL ${passed} SCREENLENS+ AGENT TESTS PASSED`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
