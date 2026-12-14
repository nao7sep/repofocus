/** Shared masking for diagnostic copies and quoted error messages. */
export const credentialField = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|x-api-key|sig|signature|x-amz-signature|x-goog-signature)$/i;

export function maskCredentials(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(\b(?:password|passwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|x-api-key|sig|signature|x-amz-signature|x-goog-signature)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"']+)/gi, '$1[REDACTED]')
    .replace(/(\b(?:cookie|set-cookie|authorization|proxy-authorization)["']?\s*=\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"']+)/gi, '$1[REDACTED]')
    .replace(/(\b(?:cookie|set-cookie|authorization|proxy-authorization)["']?\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gi, '$1[REDACTED]');
}
