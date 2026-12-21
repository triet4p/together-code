// Authorized setup-channel REST helpers for the smoke harness.
//
// Two credential planes, mirroring the earlier live harnesses:
//   - Auth Admin API with the secret key: create/delete fixture users.
//   - PostgREST with the secret key (bypasses RLS): provision isolated
//     workspaces/memberships and seed metadata, read back run-owned rows,
//     and verify absence at teardown.
// This channel provisions fixtures ONLY. It never performs an accepted
// actor step (phone answer/send, agent progress transition) — those are
// performed live by the phone owner / real agent session per the runbook.

export interface HttpResult {
  status: number;
  body: unknown;
  headers: Headers;
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export async function waitFor<T>(
  probe: () => Promise<T | null>,
  opts: { timeoutMs: number; intervalMs?: number; label: string },
): Promise<T> {
  const intervalMs = opts.intervalMs ?? 1500;
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown = null;
  for (;;) {
    try {
      const hit = await probe();
      if (hit !== null && hit !== undefined) return hit;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      const why = lastError instanceof Error ? `: ${lastError.message}` : "";
      throw new Error(`timed out after ${opts.timeoutMs}ms waiting for ${opts.label}${why}`);
    }
    await sleep(intervalMs);
  }
}

export function eq(col: string, value: string | number): string {
  return `${col}=eq.${encodeURIComponent(String(value))}`;
}

export class SetupRest {
  constructor(
    private readonly baseUrl: string,
    private readonly secretKey: string,
  ) {}

  private async req(
    method: string,
    apiPath: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<HttpResult> {
    const res = await fetch(`${this.baseUrl}${apiPath}`, {
      method,
      headers: {
        apikey: this.secretKey,
        Authorization: `Bearer ${this.secretKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = { raw: text.slice(0, 200) };
      }
    }
    return { status: res.status, body: parsed, headers: res.headers };
  }

  // --- Auth admin ---------------------------------------------------------

  async createUser(email: string, password: string): Promise<string> {
    const r = await this.req("POST", "/auth/v1/admin/users", {
      email,
      password,
      email_confirm: true,
    });
    if (r.status !== 200 && r.status !== 201) {
      throw new Error(`auth admin create user failed HTTP ${r.status}`);
    }
    const id = (r.body as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || !id) throw new Error("auth admin create user: no id returned");
    return id;
  }

  async deleteUser(id: string): Promise<number> {
    const r = await this.req("DELETE", `/auth/v1/admin/users/${encodeURIComponent(id)}`);
    return r.status;
  }

  async userStatus(id: string): Promise<number> {
    const r = await this.req("GET", `/auth/v1/admin/users/${encodeURIComponent(id)}`);
    return r.status;
  }

  // --- PostgREST tables ---------------------------------------------------

  async insert<T>(table: string, row: Record<string, unknown>): Promise<T[]> {
    const r = await this.req("POST", `/rest/v1/${table}?select=*`, row, {
      Prefer: "return=representation",
    });
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`insert into ${table} failed HTTP ${r.status}: ${preview(r.body)}`);
    }
    return r.body as T[];
  }

  async select<T>(table: string, query: string): Promise<T[]> {
    const r = await this.req("GET", `/rest/v1/${table}?${query}`);
    if (r.status < 200 || r.status >= 300) {
      throw new Error(`select from ${table} failed HTTP ${r.status}: ${preview(r.body)}`);
    }
    return r.body as T[];
  }

  async deleteWhere(table: string, query: string): Promise<number> {
    const r = await this.req("DELETE", `/rest/v1/${table}?${query}`, undefined, {
      Prefer: "return=minimal",
    });
    return r.status;
  }

  /**
   * Exact row count via the count=exact content-range total; null when
   * unreadable. `selectCol` must be a real column of the table (some
   * tables, e.g. workspace_owners, have no `id` column — counting with
   * `select=id` there is a PostgREST 400, which is exactly how an
   * unmeasured count must NOT silently arise; callers pass the table's
   * key column).
   */
  async count(table: string, query = "", selectCol = "id"): Promise<number | null> {
    try {
      const r = await this.req(
        "GET",
        `/rest/v1/${table}?select=${selectCol}&limit=0${query ? `&${query}` : ""}`,
        undefined,
        { Prefer: "count=exact" },
      );
      if (r.status < 200 || r.status >= 300) return null;
      const range = r.headers.get("content-range") ?? "";
      const total = Number(range.split("/").at(-1));
      return Number.isFinite(total) ? total : null;
    } catch {
      return null;
    }
  }
}

function preview(body: unknown): string {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? null);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}
