export interface PublicConfig {
  supabaseUrlConfigured: boolean;
}

// Browser-visible configuration only. The project URL is public by design and
// carries no authority on its own; credentials, sign-in, and data access are
// deliberately absent from the shell. The shell renders with nothing set.
export function readPublicConfig(): PublicConfig {
  const url = import.meta.env.VITE_SUPABASE_URL;
  return { supabaseUrlConfigured: typeof url === "string" && url.trim().length > 0 };
}
