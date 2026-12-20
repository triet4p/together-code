import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { PublicConfig } from "./config";
import type { SupabaseLike } from "./session";

// The one browser client factory. Created only from public env values, and
// only when both are configured; with zero env it returns null and the app
// renders its configuration-missing state instead of crashing.
//
// Auth options are load-bearing:
// - persistSession: the session survives reload in browser storage
//   (localStorage under supabase-js's default `sb-<ref>-auth-token` key —
//   never Cache Storage, so the service worker cannot serve auth responses),
// - autoRefreshToken: supabase-js refreshes an expiring session itself,
// - detectSessionInUrl: false — email+password sign-in uses no redirect
//   flow, so no session is ever read out of the URL.
export function createBrowserClient(config: PublicConfig): SupabaseLike | null {
  if (!config.configured || config.supabaseUrl === null || config.publishableKey === null) {
    return null;
  }
  const client: SupabaseClient = createClient(config.supabaseUrl, config.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return client as unknown as SupabaseLike;
}
