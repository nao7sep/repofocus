import { expect, it, vi } from 'vitest';
import { Minimatch } from 'minimatch';
import type { AlwaysShowWorkerRequest, AlwaysShowWorkerResponse } from '../src/alwaysShowWorkerProtocol';
import { Logger } from '../src/logger';
import { describeUncompilablePatterns } from '../src/userMessages';

const port = vi.hoisted(() => ({
  receive: undefined as ((request: AlwaysShowWorkerRequest) => void) | undefined,
  responses: [] as AlwaysShowWorkerResponse[],
}));
vi.mock('node:worker_threads', () => ({
  parentPort: {
    on: (_event: string, receive: typeof port.receive) => { port.receive = receive; },
    postMessage: (response: AlwaysShowWorkerResponse) => { port.responses.push(structuredClone(response)); },
  },
}));

it('transmits compilation diagnostics through the actual worker handler without starting a worker', async () => {
  const failure = new TypeError('WORKER-SENTINEL token=planted-secret', { cause: new Error('inner cause') });
  const compile = vi.spyOn(Minimatch.prototype, 'make').mockImplementationOnce(() => { throw failure; });
  try {
    await import('../src/alwaysShowWorker');
    port.receive!({ kind: 'configure', patterns: ['broken'] });
    const response = port.responses[0];
    expect(response.kind).toBe('ready');
    if (response.kind !== 'ready') throw new Error('Expected configuration response');
    expect(describeUncompilablePatterns(response.uncompilable)).toBe(
      'RepoFocus couldn\'t compile the alwaysShow pattern "broken". It is being ignored.\n\n"WORKER-SENTINEL token=[REDACTED]"',
    );
    const lines: string[] = [];
    new Logger({ appendLine: line => lines.push(line) }).warn('always_show.compile_ignored', 'Compilation failed', {
      patterns: response.uncompilable.map(({ pattern, diagnostic }) => ({ pattern, error: diagnostic })),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('planted-secret');
    expect(JSON.parse(lines[0]).data.patterns[0].error).toMatchObject({
      name: 'TypeError', message: 'WORKER-SENTINEL token=[REDACTED]', stack: failure.stack?.replaceAll('planted-secret', '[REDACTED]'),
      cause: { name: 'Error', message: 'inner cause' },
    });
  } finally {
    compile.mockRestore();
  }
});
