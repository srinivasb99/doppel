export class LoginRequiredError extends Error {
  url: string;
  site: string;
  constructor(url: string, message?: string);
}
export function rejectConsent(page: unknown): Promise<string | null>;
