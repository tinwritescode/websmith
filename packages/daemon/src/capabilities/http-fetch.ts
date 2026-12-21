import { z } from "zod";
import { DaemonError } from "../types.js";
import type { CapabilityHandler } from "./registry.js";

export const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 15_000;
export const MAX_HTTP_FETCH_TIMEOUT_MS = 120_000;

export const ALLOWED_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

export type HttpFetchMethod = (typeof ALLOWED_HTTP_METHODS)[number];

const HttpUrlSchema = z
  .string()
  .min(1, "URL is required")
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid URL: "${value}"`,
      });
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unsupported URL protocol "${parsed.protocol}" (only http: and https: are allowed)`,
      });
    }
  });

const HttpMethodSchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(z.enum(ALLOWED_HTTP_METHODS));

export const HttpFetchInputSchema = z
  .object({
    url: HttpUrlSchema,
    method: HttpMethodSchema.default("GET"),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    timeoutMs: z
      .number()
      .int()
      .min(1, "timeoutMs must be at least 1 ms")
      .max(MAX_HTTP_FETCH_TIMEOUT_MS, `timeoutMs cannot exceed ${MAX_HTTP_FETCH_TIMEOUT_MS} ms`)
      .default(DEFAULT_HTTP_FETCH_TIMEOUT_MS),
  })
  .superRefine((input, ctx) => {
    if ((input.method === "GET" || input.method === "HEAD") && input.body !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["body"],
        message: `HTTP ${input.method} requests cannot include a request body`,
      });
    }
  });

export type HttpFetchInput = z.infer<typeof HttpFetchInputSchema>;

export const HttpFetchOutputSchema = z.object({
  status: z.number().int(),
  statusText: z.string(),
  ok: z.boolean(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

export type HttpFetchOutput = z.infer<typeof HttpFetchOutputSchema>;

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export function createHttpFetchCapability(): CapabilityHandler<HttpFetchInput, HttpFetchOutput> {
  return {
    id: "http.fetch",
    inputSchema: HttpFetchInputSchema,
    outputSchema: HttpFetchOutputSchema,
    async handle(input, ctx): Promise<HttpFetchOutput> {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, input.timeoutMs);

      try {
        const response = await ctx.fetchImpl(input.url, {
          method: input.method,
          headers: input.headers,
          body: input.body,
          signal: controller.signal,
        });

        const body = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });

        return {
          status: response.status,
          statusText: response.statusText,
          ok: response.ok,
          headers,
          body,
        };
      } catch (error) {
        if (timedOut || isAbortError(error)) {
          throw new DaemonError(
            504,
            "HTTP_FETCH_TIMEOUT",
            `http.fetch timed out after ${input.timeoutMs}ms for ${input.url}`,
          );
        }
        throw new DaemonError(
          502,
          "HTTP_FETCH_FAILED",
          `http.fetch failed for ${input.url}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
