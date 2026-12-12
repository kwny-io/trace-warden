import test from 'node:test';
import assert from 'node:assert/strict';
import { sum, divide } from '../src/calc.js';

test('sum adds two numbers', () => {
  assert.equal(sum(1, 2), 3);
});

test('sum handles negatives', () => {
  assert.equal(sum(-1, -2), -3);
});

test('divide throws on zero', () => {
  assert.throws(() => divide(1, 0), RangeError);
});
