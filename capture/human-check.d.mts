export class HumanCheckError extends Error {
  url: string;
  site: string;
  vendor?: string;
  kind?: string;
  constructor(url: string, info: { vendor?: string; kind?: string });
}
export function passHumanCheck(args: { url: string; timeoutMs?: number; onStatus?: (m: string) => void }): Promise<{ site: string; passed: boolean; check: string; captureHeaded: boolean }>;
