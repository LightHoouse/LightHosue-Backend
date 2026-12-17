import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactText } from './redact.js';

test('preserve complete color labels while masking other numeric codes', () => {
  for (const label of ['Fill teks \u2192 #166534', 'Solid color hex: 123456', 'Stroke \u2192 #166534']) {
    assert.equal(redactText(label), label);
  }
  for (const label of ['OTP #166534', '#166534', 'Fill \u2192 #1665347', 'Fill \u2192 #166534 OTP 123456']) {
    assert.doesNotMatch(redactText(label), /\d{6}/);
  }
});
