/** Shared masking for diagnostic copies and quoted error messages. */
export const credentialField = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|x-api-key|sig|signature|x-amz-signature|x-goog-signature)$/i;

const authScheme = /^(Bearer|Basic)\s+/i;

export function redactValue(raw: string, preserveScheme = false): string {
  const quote = raw.length >= 2 && (raw[0] === '"' || raw[0] === "'") && raw.endsWith(raw[0])
    ? raw[0]
    : '';
  const inner = quote ? raw.slice(1, -1) : raw;
  const scheme = preserveScheme ? authScheme.exec(inner) : null;
  return `${quote}${scheme ? `${scheme[1]} ` : ''}[REDACTED]${quote}`;
}

export function maskCredentials(text: string): string {
  return text
    .replace(/(\b(?:password|passwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|x-api-key|sig|signature|x-amz-signature|x-goog-signature)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic)[ \t]+)?[^\s&,;"']+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value)}`)
    .replace(/(\b(?:cookie|set-cookie)["']?\s*=\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n&"']+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value)}`)
    .replace(/(\b(?:cookie|set-cookie)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"']+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value)}`)
    .replace(/(\b(?:cookie|set-cookie)\s*:\s*)([^\r\n]+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value)}`)
    .replace(/(\b(?:authorization|proxy-authorization)["']?\s*=\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Basic)\s+)?[^\s&,;"']+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value, true)}`)
    .replace(/(\b(?:authorization|proxy-authorization)["']\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"']+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value, true)}`)
    .replace(/(\b(?:authorization|proxy-authorization)\s*:\s*)([^\r\n]+)/gi, (_match, prefix: string, value: string) => `${prefix}${redactValue(value, true)}`)
    .replace(/(https?|ssh|git):\/\/[^\s/?#"]+@/gi, '$1://[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+(?!\[REDACTED\])[^\s"',;&]+/gi, '$1 [REDACTED]');
}
