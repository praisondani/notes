export function authSecret(): string {
  const configured = process.env.AUTH_SECRET?.trim();
  if (configured && configured !== "replace-with-a-long-random-string") return configured;
  if (process.env.NODE_ENV === "production") throw new Error("AUTH_SECRET must be configured with a long random value");
  return "notes-development-secret";
}
