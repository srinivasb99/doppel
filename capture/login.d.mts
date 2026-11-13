// Types for doppel_login (login.mjs), the login vault (vault.mjs) and the compare job (compare.mjs).
export type LoginResult = {
  site: string;
  url: string;
  signedIn: boolean;
  alreadySignedIn: boolean;
  steps: string[];
  account?: string | null;
  remembered?: boolean;
  autoTwoFactor?: boolean;
  landedOn?: string;
  title?: string;
  signedInAt?: string;
};

export function login(args: {
  url: string;
  checkUrl?: string;
  successUrl?: string;
  successSelector?: string;
  interactive?: boolean;
  headless?: boolean;
  timeoutMs?: number;
  present?: (promptUrl: string) => unknown;
  onStatus?: (message: string) => void;
}): Promise<LoginResult>;

export function forgetSite(site: string): Promise<{ site: string; forgot: boolean; keychainEntryRemoved: boolean }>;
export function openExternally(url: string): Promise<void>;
