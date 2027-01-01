/** A "YYYY-MM-DD" date `days` from now, for input that must be in the future whenever the test runs. */
export const futureDate = (days = 30): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
