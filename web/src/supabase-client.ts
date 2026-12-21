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
// - detectSessionInUrl: false — password sign-in uses no redirect flow,
//   and a sign-up confirmation return NEVER has its session read out of
//   the URL either: the confirmation link only marks the account
//   confirmed server-side, after which the user signs in with the
//   ordinary password form.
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
/**
 * The origin this app is actually being served from, derived at call
 * time. Sign-up and confirmation-resend pass it as `emailRedirectTo`
 * so Supabase's confirmation link returns here (production, preview,
 * or localhost dev) instead of the project's configured Site URL.
 * Returns undefined outside a browser (tests inject a fake origin
 * instead) or for an opaque origin; the caller then omits the option
 * and Supabase falls back to its Site URL.
 */
export function currentOrigin(): string | undefined {
  try {
    const origin = globalThis.window?.location?.origin;
    return typeof origin === "string" && origin.length > 0 && origin !== "null"
      ? origin
      : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Whether self-registration is enabled on the project, read from the
 * public auth settings (`disable_signup`). Presentation only: the
 * server stays the gate, so any failure to read the settings (offline,
 * non-200) fails open to showing the toggle and lets the honest
 * sign-up error copy explain a refusal. With no configuration there is
 * no auth screen at all, so registration reports disabled.
 */
export function signUpEnabledFromSettings(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("disable_signup" in payload)) {
    return true;
  }
  return payload.disable_signup !== true;
}

export async function fetchSignUpEnabled(
  config: PublicConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!config.configured || config.supabaseUrl === null || config.publishableKey === null) {
    return false;
  }
  try {
    const response = await fetchImpl(
      `${config.supabaseUrl.replace(/\/+$/, "")}/auth/v1/settings`,
      { headers: { apikey: config.publishableKey } },
    );
    if (!response.ok) {
      return true;
    }
    return signUpEnabledFromSettings(await response.json());
  } catch {
    return true;
  }
}
