/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Cloudflare Turnstile site key for the upload check. */
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  /** API base URL, e.g. the API Gateway stage URL. Unset locally: requests go to /api (Vite proxy). */
  readonly VITE_API_URL?: string;
  /** "dev" (default: the API's dev login) or "cognito" (Cognito hosted UI, code flow + PKCE). */
  readonly VITE_AUTH?: string;
  /** Cognito hosted UI domain, e.g. roomfit.auth.us-east-1.amazoncognito.com (https:// optional). */
  readonly VITE_COGNITO_DOMAIN?: string;
  /** Cognito app client ID (public client, no secret). */
  readonly VITE_COGNITO_CLIENT_ID?: string;
  /** Registered callback URL, e.g. https://roomfit.example.com/auth/callback. Defaults to this origin's /auth/callback. */
  readonly VITE_COGNITO_REDIRECT_URI?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
