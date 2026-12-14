import { describe, expect, it, vi } from 'vitest';
import { Logger } from '../src/logger';

function capture(): { lines: string[]; logger: Logger } {
  const lines: string[] = [];
  return { lines, logger: new Logger({ appendLine: line => lines.push(line) }) };
}

describe('Logger', () => {
  it('writes one structured JSON event per line using the universal envelope', () => {
    const { lines, logger } = capture();
    logger.info('filtering.started', 'Filtering started', { repositoryCount: 15 });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: 'info',
      event: 'filtering.started',
      message: 'Filtering started',
      data: { repositoryCount: 15 },
    });
    expect(typeof parsed.time).toBe('string');
    expect(parsed.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect('error' in parsed).toBe(false);
  });

  it('omits data and error keys when none are present', () => {
    const { lines, logger } = capture();
    logger.info('filtering.idle', 'No extra fields');

    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect('data' in parsed).toBe(false);
    expect('error' in parsed).toBe(false);
  });

  it('falls back to the host console with structured metadata when the output channel is closed', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = new Logger({ appendLine: () => { throw new Error('closed'); } });

    expect(() => logger.info('extension.stopping', 'Stopping')).not.toThrow();
    expect(consoleError).toHaveBeenCalledTimes(2);
    const fallback = JSON.parse(String(consoleError.mock.calls[1]?.[0] ?? '')) as Record<string, unknown>;
    expect(fallback).toMatchObject({
      level: 'error',
      event: 'logger.sink_failed',
      message: 'RepoFocus log sink failed.',
      error: { name: 'Error', message: 'closed' },
    });
    consoleError.mockRestore();
  });

  it('masks message credentials, nested causes and the console fallback without mutating errors', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new TypeError('SENTINEL Bearer planted-secret', {
      cause: new Error('https://user:planted-secret@example.invalid/?token=planted-secret'),
    });
    try {
      new Logger({ appendLine() { throw new Error('sink password=planted-secret'); } }).error('probe.failed', 'Failed', failure);
      expect(consoleError).toHaveBeenCalledTimes(2);
      const output = consoleError.mock.calls.flat().join('\n');
      expect(output).toContain('SENTINEL Bearer [REDACTED]');
      expect(output).toContain('TypeError');
      expect(output).not.toContain('planted-secret');
      expect(failure.message).toBe('SENTINEL Bearer planted-secret');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('masks credential fields inside data without changing their structure', () => {
    const { lines, logger } = capture();
    logger.warn('probe.fields', 'Field probe', { token: 'secret value', nested: { PASSWORD: 'kept' } });

    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      event: 'probe.fields',
      data: {
        token: '[REDACTED]',
        nested: { PASSWORD: '[REDACTED]' },
      },
    });
  });

  it('writes a warn serialization-failure event naming the failed event when data cannot be serialized', () => {
    const { lines, logger } = capture();
    const circular: Record<string, unknown> = { label: 'kept' };
    circular.self = circular;

    expect(() => logger.info('probe.circular', 'Circular probe', { circular })).not.toThrow();
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'warn',
      event: 'logger.serialization_failed',
      message: 'Log event serialization failed.',
      data: { event: 'probe.circular' },
    });
  });

  it('never throws on throwing data getters, throwing error getters, or hostile sink errors and keeps error severity', () => {
    const { lines, logger } = capture();
    const hostileData: Record<string, unknown> = {};
    Object.defineProperty(hostileData, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });
    const originalError = new TypeError('original failure');
    expect(() => logger.error('probe.hostile_data', 'Hostile data', originalError, hostileData)).not.toThrow();
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'error',
      event: 'logger.serialization_failed',
      data: { event: 'probe.hostile_data' },
      error: { name: 'TypeError', message: 'original failure' },
    });

    const hostileError = new Error('hostile error');
    Object.defineProperty(hostileError, 'code', {
      get() {
        throw new Error('code getter exploded');
      },
    });
    expect(() => logger.error('probe.hostile_error', 'Hostile error', hostileError)).not.toThrow();
    const parsedHostileError = JSON.parse(lines[1] ?? '') as { error: { code: string; message: string } };
    expect(parsedHostileError.error.message).toBe('hostile error');
    expect(parsedHostileError.error.code).toContain('code getter exploded');

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const hostileSinkError = new Error('sink exploded');
      Object.defineProperty(hostileSinkError, 'cause', {
        get() {
          throw new Error('cause getter exploded');
        },
      });
      const failingLogger = new Logger({
        appendLine() {
          throw hostileSinkError;
        },
      });
      expect(() => failingLogger.info('probe.hostile_sink', 'Hostile sink')).not.toThrow();
      expect(consoleError).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('records error name, message, stack, and cause', () => {
    const { lines, logger } = capture();
    logger.error('visibility.compatibility_failed', 'Compatibility failed', new Error('outer', { cause: new TypeError('inner') }));
    const event = JSON.parse(lines[0] ?? '') as { error: { name: string; cause: { name: string }; stack: string } };

    expect(event.error.name).toBe('Error');
    expect(event.error.stack).toContain('outer');
    expect(event.error.cause.name).toBe('TypeError');
  });

  it('records the error a warning carries', () => {
    const { lines, logger } = capture();
    logger.warn('repository.evaluation_failed', 'Evaluation probe', { repository: '/work/alpha' }, new RangeError('bad count'));

    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'warn',
      event: 'repository.evaluation_failed',
      data: { repository: '/work/alpha' },
      error: { name: 'RangeError', message: 'bad count' },
    });
  });
});
