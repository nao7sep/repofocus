import { maskCredentials, credentialField } from './maskCredentials';

type LogLevel = 'error' | 'info' | 'warn';

export interface LogSink {
  appendLine(value: string): void;
}

function serializeError(error: unknown, seen = new Set<unknown>()): unknown {
  if (!(error instanceof Error)) return { name: typeof error, message: String(error) };
  if (seen.has(error)) {
    return { name: error.name, message: error.message, cause: '[circular]' };
  }
  seen.add(error);
  const rawCode = (error as Error & { code?: unknown }).code;
  const code =
    rawCode === undefined || typeof rawCode === 'string' || typeof rawCode === 'number' || typeof rawCode === 'boolean'
      ? rawCode
      : String(rawCode);
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    code,
    cause: error.cause === undefined ? undefined : serializeError(error.cause, seen),
  };
}

function maskLogValue(key: string, value: unknown): unknown {
  if (credentialField.test(key)) {
    const scheme = typeof value === 'string' && /^(?:authorization|proxy-authorization)$/i.test(key)
      ? /^(Bearer|Basic)\s+/i.exec(value)
      : null;
    return scheme ? `${scheme[1]} [REDACTED]` : '[REDACTED]';
  }
  if (value instanceof Error) return serializeError(value);
  return typeof value === 'string' ? maskCredentials(value) : value;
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
      line = JSON.stringify({
        time: new Date().toISOString(),
        level: level === 'error' ? 'error' : 'warn',
        event: 'logger.serialization_failed',
        message: 'Log event serialization failed.',
        data: { event },
        error: serializeError(error !== undefined ? error : serializationError),
      }, maskLogValue);
    }

    try {
      this.sink.appendLine(line);
    } catch (sinkError) {
      // An OutputChannel can close before deactivation finishes; the console keeps the line.
      console.error(line);
      console.error(JSON.stringify({
        time: new Date().toISOString(),
        level: 'error',
        event: 'logger.sink_failed',
        message: 'RepoFocus log sink failed.',
        error: serializeError(sinkError),
      }, maskLogValue));
    }
  }
}
