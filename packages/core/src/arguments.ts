import { z } from "zod";

/** A strict object whose error for an unknown key lists the valid ones, so an agent can correct a misspelled name. */
export function strictArguments<TShape extends z.ZodRawShape>(shape: TShape) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown: ${issue.keys.join(", ")}. Allowed: ${Object.keys(shape).join(", ") || "none"}`
        : undefined,
  });
}

/** What the caller has to correct. Only describes the arguments themselves, so it can go into a public error. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map(({ path, message }) => (path.length > 0 ? `${path.join(".")}: ${message}.` : `${message}.`))
    .join(" ");
}
