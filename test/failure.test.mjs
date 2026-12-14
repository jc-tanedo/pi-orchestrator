import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure } from '../failure.js'

const classify = (text, command, expected = false, toolName = 'bash') => classifyFailure({ toolName, content: [{ text }] }, command, expected)

test('shell, Context Mode and permission errors are not reasoning failures', () => {
  assert.equal(classify('bash: line 1: python3: command not found\nCommand exited with code 127', 'python3 -V'), 'missingExecutable')
  assert.equal(classify('Exit code: 127\nstderr:\n/tmp/script.sh: 2: python3: not found', '', false, 'ctx_execute'), 'missingExecutable')
  assert.equal(classify('EACCES: permission denied, open', '', false, 'read'), 'permissionDenied')
  assert.equal(classify('permission denied in test fixture\nCommand exited with code 1', 'npm test'), 'testFailure')
  assert.equal(classify('bash: line 1: foo: command not found\nCommand exited with code 1', 'npm test'), 'testFailure')
})

test('only explicitly anticipated assertion failures are expected red tests', () => {
  const failed = 'not ok 1 - new behavior\n  code: ERR_ASSERTION\nCommand exited with code 1'
  assert.equal(classify(failed, 'node --test', true), 'expectedTestFailure')
  assert.equal(classify(failed, 'node --test'), 'testFailure')
  assert.equal(classify('SyntaxError: Unexpected end', 'node --test', true), 'testFailure')
  assert.equal(classify('unknown error', 'exit 1'), 'executionError')
})
