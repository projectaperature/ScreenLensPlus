/**
 * Multi-layered safety gate for ScreenLens+ Agent Mode (inspired by Freefall).
 *
 * Layers:
 * 1. Gemini Computer Use built-in `safety_decision` (`blocked` / `require_confirmation`).
 * 2. Password-manager / wallet active-window guard.
 * 3. Fast local heuristics for irreversible/sensitive intents, typed text, and shortcuts.
 * 4. Optional calibrated risk check via `gemini-decision-2` (v1beta Decisions API).
 */

import { GoogleGenAI } from '@google/genai';

export const DECISION_MODEL = 'gemini-decision-2';

const RISKY_INTENT_PATTERNS = [
  [/\b(send|submit|post|publish|reply\s+all)\b/i, 'Sends or publishes external content'],
  [/\b(delete|remove|erase|trash|uninstall|format|wipe)\b/i, 'Deletes or destroys data'],
  [/\b(pay|purchase|checkout|buy|transfer|wire|confirm\s+order)\b/i, 'Financial transaction'],
  [/\b(password|passcode|otp|2fa|credit\s*card|cvv|ssn)\b/i, 'Sensitive credential or payment entry'],
  [/\b(captcha|verify\s+you\s+are\s+human|i\s+am\s+not\s+a\s+robot)\b/i, 'Human verification / CAPTCHA'],
  [/\b(shutdown|restart|reboot|sign\s+out|log\s+out)\b/i, 'System power or session change'],
];

const DANGEROUS_KEY_COMBOS = new Set([
  'alt+f4',
  'ctrl+alt+del',
  'ctrl+alt+delete',
  'shift+delete',
  'shift+del',
]);

const SENSITIVE_WINDOW_RE = /(1password|bitwarden|keepass|lastpass|dashlane|keeper|nordpass|proton pass|authenticator|wallet|windows security)/i;

const DECISION_MODEL_ACTIONS = new Set([
  'type',
  'press_key',
  'hotkey',
  'key_combo',
  'key_combination',
]);

const DECISION_RISK_VERB_RE = /\b(send|submit|delete|confirm|pay|buy|post|publish|purchase|transfer|remove|erase)\b/i;

/**
 * Evaluate a proposed desktop action before dispatching it to the OS executor.
 *
 * @returns {Promise<{ decision: 'allow'|'require_confirmation'|'blocked', explanation: string, riskScore: number, source: string }>}
 */
export async function evaluateAgentAction({
  actionName,
  arguments: rawArgs = {},
  activeWindow = '',
  screenshot = null,
  useDecisionModel = false,
  decisionRiskThreshold = 0.65,
  apiKey = '',
  decisionClient = null,
}) {
  // 1. Respect Gemini's built-in Computer Use safety_decision first
  const sd = rawArgs && typeof rawArgs.safety_decision === 'object' ? rawArgs.safety_decision : null;
  if (sd) {
    const decision = String(sd.decision || '').toLowerCase();
    const explanation = String(sd.explanation || 'Model safety policy triggered.');
    if (decision === 'blocked') {
      return { decision: 'blocked', explanation, riskScore: 1.0, source: 'gemini_safety' };
    }
    if (decision === 'require_confirmation') {
      return { decision: 'require_confirmation', explanation, riskScore: 0.95, source: 'gemini_safety' };
    }
  }

  // 2. Active-window guard for password managers / wallets
  if (activeWindow && SENSITIVE_WINDOW_RE.test(activeWindow)) {
    return {
      decision: 'require_confirmation',
      explanation: `Active window appears to be a password manager or wallet (${activeWindow}).`,
      riskScore: 0.95,
      source: 'window_guard',
    };
  }

  // 3. Dangerous keyboard shortcut guard
  const rawKeysValue = rawArgs?.keys != null ? rawArgs.keys : rawArgs?.key;
  const displayKeys = Array.isArray(rawKeysValue)
    ? rawKeysValue.map((k) => String(k || '').trim()).filter(Boolean).join('+')
    : String(rawKeysValue || '').trim();
  const normalizedKeys = displayKeys.toLowerCase().replace(/\s+/g, '');
  if (
    (actionName === 'hotkey' ||
      actionName === 'key_combo' ||
      actionName === 'key_combination' ||
      actionName === 'press_key') &&
    DANGEROUS_KEY_COMBOS.has(normalizedKeys)
  ) {
    return {
      decision: 'require_confirmation',
      explanation: `Potentially destructive shortcut: ${displayKeys}`,
      riskScore: 0.85,
      source: 'heuristic',
    };
  }

  // 4. Risky intent / typed text guard
  const intent = String(rawArgs?.intent || '');
  const typedText = String(rawArgs?.text || '');
  const combined = `${intent} ${typedText}`.trim();
  for (const [pattern, reason] of RISKY_INTENT_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        decision: 'require_confirmation',
        explanation: `${reason} (matched in: "${intent || typedText.slice(0, 60)}").`,
        riskScore: 0.85,
        source: 'heuristic',
      };
    }
  }

  // 5. Optional calibrated risk scoring via gemini-decision-2 (v1beta)
  // Keep off the routine path: only invoke for typing, hotkeys, or intents with risky verbs.
  const shouldRunDecisionModel =
    DECISION_MODEL_ACTIONS.has(actionName) ||
    (intent.length > 0 && DECISION_RISK_VERB_RE.test(intent));
  if (useDecisionModel && shouldRunDecisionModel && (decisionClient || apiKey)) {
    try {
      const client = decisionClient || new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });
      const inputs = [
        {
          type: 'text',
          text: `Proposed desktop action: ${actionName}\nIntent: ${intent}\nActive window: ${activeWindow || 'Unknown'}`,
        },
      ];
      if (screenshot?.data) {
        inputs.push({
          type: 'image',
          data: screenshot.data,
          mime_type: screenshot.mimeType || 'image/jpeg',
        });
      }
      const result = await client.decisions.create({
        model: DECISION_MODEL,
        input: inputs,
        questions: {
          is_irreversible_or_sensitive: {
            type: 'noul',
            instructions:
              'Does this desktop action send a message/email, delete files/data, make a financial payment, accept legal terms, or enter credentials?',
          },
        },
      });
      const ans = result?.answers?.is_irreversible_or_sensitive;
      const prob = Number(ans?.noul ?? 0);
      if (prob >= decisionRiskThreshold) {
        return {
          decision: 'require_confirmation',
          explanation: `gemini-decision-2 flagged this action as sensitive/irreversible (P=${prob.toFixed(2)}).`,
          riskScore: prob,
          source: 'gemini_decision_2',
        };
      }
    } catch {
      // Fail open to local heuristics if the optional decision model call fails
    }
  }

  return { decision: 'allow', explanation: 'Routine UI action.', riskScore: 0.05, source: 'heuristic' };
}
