import type { UncompilablePattern } from './alwaysShow';

export type AlwaysShowWorkerRequest =
  | { readonly kind: 'configure'; readonly patterns: readonly string[] }
  | { readonly kind: 'match'; readonly path: string };

export type AlwaysShowWorkerResponse =
  | { readonly kind: 'ready'; readonly uncompilable: readonly UncompilablePattern[] }
  | { readonly kind: 'match'; readonly matches: boolean }
  | { readonly kind: 'failure'; readonly error: { readonly name: string; readonly message: string; readonly stack?: string } };
