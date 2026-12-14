const tests = /^(?:npm (?:run )?test|node --test|(?:python -m )?pytest|cargo test)$/

export const isTestCommand = command => tests.test(command.trim())

// Classify only failed results. No command, path or output is retained in telemetry.
export function classifyFailure(result, command = '', expectedRed = false) {
  const tool = result.toolName
  const text = result.content?.map(c => c.text ?? '').join('\n') ?? ''
  const shell = tool === 'bash' || tool === 'ctx_execute'
  const exit = text.match(/Command exited with code (\d+)\s*$/i)?.[1] ?? text.match(/^Exit code: (\d+)\s*$/mi)?.[1]
  if (shell && exit === '127' && /: (?:command not found|not found|No such file or directory)\s*$/mi.test(text)) return 'missingExecutable'
  if (tool === 'bash' && isTestCommand(command)) {
    if (expectedRed && exit === '1' && /\b(?:ERR_ASSERTION|AssertionError)\b/.test(text)
        && !/SyntaxError|ReferenceError|TypeError|MODULE_NOT_FOUND/.test(text)) return 'expectedTestFailure'
    return 'testFailure'
  }
  if ((shell || ['read', 'write', 'edit'].includes(tool)) && /\b(?:EACCES|EPERM)\b|: permission denied\b/i.test(text)) return 'permissionDenied'
  if (tool === 'read' && /\bENOENT\b|no such file or directory|file not found/i.test(text)) return 'missingPath'
  return 'executionError'
}

export const escalates = kind => kind === 'testFailure' || kind === 'executionError'
