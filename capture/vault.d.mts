export type SiteRecord = {
  site: string;
  loginUrl?: string;
  checkUrl?: string;
  landedOn?: string;
  title?: string;
  signedInAt?: string;
  account?: string | null;
  remembered?: boolean;
  autoTwoFactor?: boolean;
};
export function readRegistry(): Promise<Record<string, SiteRecord>>;
export function keychainAvailable(): boolean;
