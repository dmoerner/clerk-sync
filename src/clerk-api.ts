import { ClerkApiError } from './errors.js';
import type { RawObject } from './types.js';

export const PAGE_LIMIT = 500;

/**
 * A thin Backend API client that returns the API's JSON exactly as sent (snake_case), so `_raw`
 * has the same shape whichever path wrote it. The `@clerk/backend` SDK deserializes responses into
 * camelCase classes, which is why it is not used for reads or writes here.
 */
export class ClerkApi {
  readonly #secretKey: string;
  readonly #baseUrl: string;

  constructor(secretKey: string, apiUrl = 'https://api.clerk.com') {
    this.#secretKey = secretKey;
    this.#baseUrl = apiUrl.replace(/\/+$/, '');
  }

  async request<T>(
    method: 'GET' | 'PATCH',
    path: string,
    opts: { query?: Record<string, string | number>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.#baseUrl}/v1${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.#secretKey}`,
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (!res.ok) {
      throw new ClerkApiError(method, path, res.status, await res.text().catch(() => ''));
    }
    return (await res.json()) as T;
  }

  /** Returns null on 404. */
  async getUser(userId: string): Promise<RawObject | null> {
    try {
      return await this.request<RawObject>('GET', `/users/${encodeURIComponent(userId)}`);
    } catch (err) {
      if (err instanceof ClerkApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** GET /v1/users returns a bare array when offset paging is used. */
  async listUsers(offset: number, limit = PAGE_LIMIT): Promise<RawObject[]> {
    const body = await this.request<RawObject[] | { data: RawObject[] }>('GET', '/users', {
      query: { limit, offset, order_by: '+created_at' },
    });
    return Array.isArray(body) ? body : body.data;
  }

  async listOrganizations(offset: number, limit = PAGE_LIMIT): Promise<RawObject[]> {
    try {
      const body = await this.request<{ data: RawObject[] }>('GET', '/organizations', {
        query: { limit, offset, order_by: '+created_at' },
      });
      return body.data;
    } catch (err) {
      if (organizationsDisabled(err)) return [];
      throw err;
    }
  }

  /** Instance-wide membership list. */
  async listMemberships(offset: number, limit = PAGE_LIMIT): Promise<RawObject[]> {
    try {
      const body = await this.request<{ data: RawObject[] }>('GET', '/organization_memberships', {
        query: { limit, offset, order_by: '+created_at' },
      });
      return body.data;
    } catch (err) {
      if (organizationsDisabled(err)) return [];
      throw err;
    }
  }

  async listOrganizationMemberships(organizationId: string, offset: number, limit = PAGE_LIMIT): Promise<RawObject[]> {
    const body = await this.request<{ data: RawObject[] }>(
      'GET',
      `/organizations/${encodeURIComponent(organizationId)}/memberships`,
      { query: { limit, offset, order_by: '+created_at' } },
    );
    return body.data;
  }

  updateUser(userId: string, body: Record<string, unknown>): Promise<RawObject> {
    return this.request<RawObject>('PATCH', `/users/${encodeURIComponent(userId)}`, { body });
  }

  updateUserMetadata(userId: string, body: Record<string, unknown>): Promise<RawObject> {
    return this.request<RawObject>('PATCH', `/users/${encodeURIComponent(userId)}/metadata`, { body });
  }

  updateOrganization(organizationId: string, body: Record<string, unknown>): Promise<RawObject> {
    return this.request<RawObject>('PATCH', `/organizations/${encodeURIComponent(organizationId)}`, { body });
  }
}

/** An instance without the organizations feature answers its list endpoints with 403: it has none to sync. */
function organizationsDisabled(err: unknown): boolean {
  return err instanceof ClerkApiError && err.status === 403 && err.message.includes('organization_not_enabled_in_instance');
}

/** Pages an offset/limit list endpoint until a short page. */
export async function* pages(
  fetchPage: (offset: number, limit: number) => Promise<RawObject[]>,
  limit = PAGE_LIMIT,
): AsyncGenerator<RawObject[]> {
  for (let offset = 0; ; offset += limit) {
    const page = await fetchPage(offset, limit);
    if (page.length > 0) yield page;
    if (page.length < limit) return;
  }
}
