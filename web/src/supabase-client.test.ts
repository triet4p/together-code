import { describe, expect, it, vi } from "vitest";
import type { PublicConfig } from "./config";
import { currentOrigin, fetchSignUpEnabled, signUpEnabledFromSettings } from "./supabase-client";

describe("currentOrigin", () => {
  it("returns the serving origin in a browser context", () => {
    expect(currentOrigin()).toBe(window.location.origin);
  });
});

const CONFIGURED: PublicConfig = {
  supabaseUrlConfigured: true,
  supabaseUrl: "https://example.supabase.co",
  publishableKey: "publishable-test-key",
  vapidPublicKey: null,
  configured: true,
};

describe("signUpEnabledFromSettings", () => {
  it("reads disable_signup from the settings payload", () => {
    expect(signUpEnabledFromSettings({ disable_signup: true })).toBe(false);
    expect(signUpEnabledFromSettings({ disable_signup: false })).toBe(true);
    expect(signUpEnabledFromSettings({})).toBe(true);
    expect(signUpEnabledFromSettings(null)).toBe(true);
    expect(signUpEnabledFromSettings("unexpected")).toBe(true);
  });
});

describe("fetchSignUpEnabled", () => {
  it("queries the public settings endpoint with the publishable key as apikey", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ disable_signup: true }),
    })) as unknown as typeof fetch;
    await expect(fetchSignUpEnabled(CONFIGURED, fetchImpl)).resolves.toBe(false);
    expect(fetchImpl).toHaveBeenCalledWith("https://example.supabase.co/auth/v1/settings", {
      headers: { apikey: "publishable-test-key" },
    });
  });

  it("fails open to showing the toggle when the settings read fails", async () => {
    const rejecting = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await expect(fetchSignUpEnabled(CONFIGURED, rejecting)).resolves.toBe(true);

    const notOk = vi.fn(async () => ({
      ok: false,
      json: async () => ({ disable_signup: true }),
    })) as unknown as typeof fetch;
    await expect(fetchSignUpEnabled(CONFIGURED, notOk)).resolves.toBe(true);
  });

  it("reports disabled without a network call when unconfigured", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;
    const unconfigured: PublicConfig = { ...CONFIGURED, configured: false };
    await expect(fetchSignUpEnabled(unconfigured, fetchImpl)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
