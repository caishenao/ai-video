import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultLlmProtocolForProvider } from './modelPresets.js';

test('OpenAI-compatible LLM providers default to Chat Completions', () => {
  assert.equal(defaultLlmProtocolForProvider('openai_compatible'), 'openai_chat');
});

test('Responses providers keep the Responses API as their default', () => {
  assert.equal(defaultLlmProtocolForProvider('openai_responses'), 'openai_responses');
});
