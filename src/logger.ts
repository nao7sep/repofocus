import { maskCredentials, credentialField } from './maskCredentials';

type LogLevel = 'error' | 'info' | 'warn';

export interface LogSink {
  appendLine(value: string): void;
}

function safeReadProperty(target: object, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key];
  } catch (readError) {
    return `[unreadable ${key}: ${safeErrorSummary(readError)}]`;
  }
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unstringifiable]';
  }
}

function safeErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const name = safeString(safeReadProperty(error, 'name'));
    const message = safeString(safeReadProperty(error, 'message'));
    return message ? `${name}: ${message}` : name;
  }
  return safeString(error);
}

function serializeError(error: unknown, seen = new Set<unknown>()): unknown {
  if (!(error instanceof Error)) return { name: typeof error, message: safeString(error) };
  if (seen.has(error)) {
    return {
      name: safeString(safeReadProperty(error, 'name')),
      message: safeString(safeReadProperty(error, 'message')),
      cause: '[circular]',
    };
  }
  seen.add(error);
  const rawCode = safeReadProperty(error, 'code');
  const code =
    rawCode === undefined || typeof rawCode === 'string' || typeof rawCode === 'number' || typeof rawCode === 'boolean'
      ? rawCode
      : safeString(rawCode);
  const rawCause = safeReadProperty(error, 'cause');
  return {
    name: safeString(safeReadProperty(error, 'name')),
    message: safeString(safeReadProperty(error, 'message')),
    stack: safeReadProperty(error, 'stack') === undefined ? undefined : safeString(safeReadProperty(error, 'stack')),
    code,
    cause: rawCause === undefined ? undefined : serializeError(rawCause, seen),
  };
}

function maskLogValue(key: string, value: unknown): unknown {
  if (credentialField.test(key)) return '[REDACTED]';
  if (value instanceof Error) return serializeError(value);
  return typeof value === 'string' ? maskCredentials(value) : value;
}

function safeFallbackLine(level: LogLevel, event: string, message: string, sourceEvent?: string, cause?: unknown): string {
  const time = new Date().toISOString();
  const payload: Record<string, unknown> = {
    time,
    level,
    event,
    message,
  };
  if (sourceEvent !== undefined) payload.data = { event: sourceEvent };
  if (cause !== undefined) {
    payload.error = { name: 'Error', message: maskCredentials(safeErrorSummary(cause)) };
  }
  return JSON.stringify(payload);
}

export class Logger {
  constructor(private readonly sink: LogSink) {}

  info(event: string, message: string, data?: Readonly<Record<string, unknown>>): void {
    this.write('info', event, message, data);
  }

  warn(event: string, message: string, data?: Readonly<Record<string, unknown>>, error?: unknown): void {
    this.write('warn', event, message, data, error);
  }

  error(event: string, message: string, error: unknown, data?: Readonly<Record<string, unknown>>): void {
    this.write('error', event, message, data, error);
  }

  private write(
    level: LogLevel,
    event: string,
    message: string,
    data?: Readonly<Record<string, unknown>>,
    error?: unknown,
  ): void {
    let line: string;
    try {
      const hasData = data !== undefined && Object.values(data).some(value => value !== undefined);
      line = JSON.stringify({
        time: new Date().toISOString(),
        level,
        event,
        message,
        ...(hasData ? { data } : {}),
        ...(error !== undefined ? { error: serializeError(error) } : {}),
      }, maskLogValue);
    } catch (serializationError) {
      const fallbackLevel: LogLevel = level === 'error' ? 'error' : 'warn';
      const fallbackError = error !== undefined ? error : serializationError;
      try {
        line = JSON.stringify({
          time: new Date().toISOString(),
          level: fallbackLevel,
          event: 'logger.serialization_failed',
          message: 'Log event serialization failed.',
          data: { event },
          error: serializeError(fallbackError),
        }, maskLogValue);
      } catch {
        line = safeFallbackLine(
          fallbackLevel,
          'logger.serialization_failed',
          'Log event serialization failed.',
          event,
          fallbackError,
        );
      }
    }

    try {
      this.sink.appendLine(line);
    } catch (sinkError) {
      // An OutputChannel can close before deactivation finishes; the console keeps the line.
      console.error(line);
      try {
        console.error(JSON.stringify({
          time: new Date().toISOString(),
          level: 'error',
          event: 'logger.sink_failed',
          message: 'RepoFocus log sink failed.',
          error: serializeError(sinkError),
        }, maskLogValue));
      } catch {
        console.error(safeFallbackLine('error', 'logger.sink_failed', 'RepoFocus log sink failed.', undefined, sinkError));
      }
    }
  }
}
