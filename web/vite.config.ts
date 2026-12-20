import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vite";

interface HttpsOptions {
  cert: Buffer;
  key: Buffer;
}

// Local HTTPS for the dev/preview server only, enabled when the operator points
// WEB_DEV_CERT_PATH / WEB_DEV_KEY_PATH at locally generated certificate files
// (see README.md). Unset by default: plain Vite defaults apply and no
// certificate material is ever committed to the repository.
function localHttps(): HttpsOptions | undefined {
  const certPath = process.env.WEB_DEV_CERT_PATH;
  const keyPath = process.env.WEB_DEV_KEY_PATH;
  if (!certPath && !keyPath) {
    return undefined;
  }
  if (!certPath || !keyPath || !existsSync(certPath) || !existsSync(keyPath)) {
    throw new Error(
      "WEB_DEV_CERT_PATH and WEB_DEV_KEY_PATH must both point at existing local certificate files.",
    );
  }
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

export default defineConfig({
  server: { https: localHttps() },
  preview: { https: localHttps() },
});
