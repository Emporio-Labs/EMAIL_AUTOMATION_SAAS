import type { NextFunction, Request, Response } from 'express';
import { requireAuth } from './require-auth';
import { requireTenant } from './require-tenant';
import { requireApiKey } from './require-api-key';

export const KNOWN_API_KEY_SCOPES = [
  'contacts:read',
  'contacts:verify',
  'campaigns:read',
  'emails:send_on_request',
] as const;

export type ApiKeyScope = (typeof KNOWN_API_KEY_SCOPES)[number];

/**
 * Legacy API keys have `scopes == null` (full access).
 * Scoped API keys must explicitly list the required scope (or '*').
 */
export function hasScope(scopes: string[] | null | undefined, requiredScope: string): boolean {
  if (scopes === null || scopes === undefined) {
    return true;
  }
  return scopes.includes('*') || scopes.includes(requiredScope);
}

/** Ensures an API-key request carries the required scope (dashboard JWT requests pass through). */
export function requireScope(scope: ApiKeyScope) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!request.apiKey) {
      next();
      return;
    }

    if (!hasScope(request.apiKey.scopes, scope)) {
      response.status(403).json({
        error: `API key is missing required scope "${scope}"`,
        requiredScope: scope,
      });
      return;
    }

    next();
  };
}

/** Accepts either an x-api-key (checked against `scope`) or a dashboard Bearer JWT. */
export function requireAuthOrApiKey(scope?: ApiKeyScope) {
  return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    const apiKeyHeader = request.headers['x-api-key'];
    if (typeof apiKeyHeader !== 'undefined') {
      await requireApiKey(request, response, () => {
        if (response.headersSent) return;
        if (scope && !hasScope(request.apiKey?.scopes, scope)) {
          response.status(403).json({
            error: `API key is missing required scope "${scope}"`,
            requiredScope: scope,
          });
          return;
        }
        next();
      });
      return;
    }

    await requireAuth(request, response, () => undefined);
    if (response.headersSent) return;
    await requireTenant(request, response, next);
  };
}
