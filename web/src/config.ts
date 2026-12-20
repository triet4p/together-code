export interface PublicConfig {
  supabaseUrlConfigured: boolean;
  supabaseUrl: string | null;
  publishableKey: string | null;
  configured: boolean;
}

// Browser-visible configuration only: the public project URL and publishable
// key ship in the bundle by design and carry no authority on their own. No
// secret, service-role, or daemon credential is ever read here. The app
// renders a configuration-missing state with nothing set.
export function readPublicConfig(): PublicConfig {
  const rawUrl = import.meta.env.VITE_SUPABASE_URL;
  const rawKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const url = typeof rawUrl === "string" && rawUrl.trim().length > 0 ? rawUrl.trim() : null;
  const key = typeof rawKey === "string" && rawKey.trim().length > 0 ? rawKey.trim() : null;
  return {
    supabaseUrlConfigured: url !== null,
    supabaseUrl: url,
    publishableKey: key,
    configured: url !== null && key !== null,
  };
}
