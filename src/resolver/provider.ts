import { z } from 'zod';
import type {
  Candidate,
  CoreResolveOptions,
  Extraction,
  InputKind,
  Issue,
  ModelRun,
  ResultMetadata,
  RetrievedPage,
} from './types.js';

export type RedirectPolicy = 'same-provider' | 'same-resource' | 'any-provider';

export interface ProviderMatch {
  kind: InputKind;
  canonicalUrl: string;
  id?: string;
  /** Defaults to same-provider. same-resource also requires a stable id. */
  redirectPolicy?: RedirectPolicy;
}

export interface ClassifiedUrl extends ProviderMatch {
  platform: string;
}

export interface ProviderContext {
  suppliedUrl: string;
  page: RetrievedPage;
  match: ClassifiedUrl;
  now: () => Date;
  /**
   * Fetch another public page through the resolver's own transport, with the same URL policy,
   * redirect checks, body limit, and timeout as the main request. Rejects when the fetch fails.
   */
  fetchLinked: (url: string) => Promise<RetrievedPage>;
  /** Record an actual model request, including attempts that later fail. */
  recordModelRun: (run: ModelRun) => void;
}

const nonemptyText = z.string().refine((value) => value.trim().length > 0);
const jsonPointer = z.string().refine((value) => value === '' || value.startsWith('/'));

export const issueSchema = z.strictObject({
  code: nonemptyText,
  path: jsonPointer,
  message: nonemptyText,
  severity: z.enum(['warning', 'blocking']),
  params: z.record(z.string(), z.unknown()).optional(),
});

export const fieldEvidenceSchema = z.strictObject({
  path: jsonPointer,
  sourceIndex: z
    .number()
    .int()
    .refine((index): boolean => index === 0),
  locator: nonemptyText,
  excerpt: z.string(),
  method: z.enum(['structured', 'text', 'model']),
});

export const providerSourceSchema = z.strictObject({
  finalUrl: nonemptyText.nullable().optional(),
  retrievedAt: nonemptyText.optional(),
});

export const providerErrorSchema = z.strictObject({
  code: nonemptyText,
  message: nonemptyText,
});

const resultMetadata = {
  nativeProvenance: z
    .custom<ResultMetadata['nativeProvenance']>(
      (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
    )
    .optional(),
  sourceRelationship: z.enum(['source-linked', 'unverified']).optional(),
  source: providerSourceSchema.optional(),
};

export const providerResultExtractedSchema = z.strictObject({
  ...resultMetadata,
  outcome: z.literal('extracted'),
  // Validate the envelope here; OpenAjang core validates the event itself.
  candidate: z.record(z.string(), z.unknown()) as z.ZodType<Candidate>,
  eventCount: z.number().int().positive(),
  issues: z.array(issueSchema),
  evidence: z.array(fieldEvidenceSchema),
  preserveDocument: z.boolean().optional(),
});

const terminalMetadata = {
  ...resultMetadata,
  issues: z.array(issueSchema).optional(),
  evidence: z.array(fieldEvidenceSchema).optional(),
};

export const providerResultEmptySchema = z.strictObject({
  ...terminalMetadata,
  outcome: z.literal('empty'),
  error: providerErrorSchema.optional(),
});

export const providerResultBlockedSchema = z.strictObject({
  ...terminalMetadata,
  outcome: z.literal('blocked'),
  error: providerErrorSchema,
});

export const providerResultFailedSchema = z.strictObject({
  ...terminalMetadata,
  outcome: z.literal('failed'),
  error: providerErrorSchema,
});

/**
 * The provider does not own the fetched page, so the core may try the next matching provider.
 * Empty, blocked, and failed results are terminal and never decline.
 */
export const providerResultDeclinedSchema = z.strictObject({
  outcome: z.literal('declined'),
});

export const providerResultSchema = z.discriminatedUnion('outcome', [
  providerResultExtractedSchema,
  providerResultEmptySchema,
  providerResultBlockedSchema,
  providerResultFailedSchema,
  providerResultDeclinedSchema,
]);

export type ProviderSourceMetadata = z.infer<typeof providerSourceSchema>;
export type ProviderResultExtracted = z.infer<typeof providerResultExtractedSchema>;
export type ProviderResultEmpty = z.infer<typeof providerResultEmptySchema>;
export type ProviderResultBlocked = z.infer<typeof providerResultBlockedSchema>;
export type ProviderResultFailed = z.infer<typeof providerResultFailedSchema>;
export type ProviderResultDeclined = z.infer<typeof providerResultDeclinedSchema>;
export type ProviderResult = z.infer<typeof providerResultSchema>;

export interface ToProviderResultOptions {
  preserveDocument?: boolean;
  nativeProvenance?: ResultMetadata['nativeProvenance'];
  sourceRelationship?: ResultMetadata['sourceRelationship'];
  source?: ProviderSourceMetadata;
  isBlocked?: (issue: Issue) => boolean;
}

/**
 * Convert a pure parser Extraction into a discriminated ProviderResult.
 * Handles empty extractions and normalizes the first blocking issue into an explicit error.
 */
export function toProviderResult(
  extraction: Extraction,
  options: ToProviderResultOptions = {},
): ProviderResult {
  const issues = extraction.issues;
  const evidence = extraction.evidence;
  const firstBlocking = issues.find((i) => i.severity === 'blocking');
  const blocked = issues.find(
    (issue) => issue.severity === 'blocking' && options.isBlocked?.(issue),
  );

  if (blocked) {
    return {
      outcome: 'blocked',
      error: { code: blocked.code, message: blocked.message },
      issues,
      evidence,
      nativeProvenance: options.nativeProvenance,
      sourceRelationship: options.sourceRelationship,
      source: options.source,
    };
  }

  if (extraction.eventCount === 0) {
    return {
      outcome: 'empty',
      error: {
        code: firstBlocking?.code ?? 'ERR_NO_EVENT_FOUND',
        message: firstBlocking?.message ?? 'No event identified at target URL',
      },
      issues,
      evidence,
      nativeProvenance: options.nativeProvenance,
      sourceRelationship: options.sourceRelationship,
      source: options.source,
    };
  }

  return {
    outcome: 'extracted',
    candidate: extraction.candidate,
    eventCount: extraction.eventCount,
    issues,
    evidence,
    preserveDocument: options.preserveDocument,
    nativeProvenance: options.nativeProvenance,
    sourceRelationship: options.sourceRelationship,
    source: options.source,
  };
}

/** Trusted in-process adapter. match is synchronous and performs no I/O. */
export interface ResolverProvider {
  readonly id: string;
  /** Return null to decline. Throw to reject a URL owned by this provider. */
  match: (url: URL) => ProviderMatch | null;
  /** Return { outcome: 'declined' } only when this provider does not own the fetched page. */
  resolve: (context: ProviderContext) => ProviderResult | Promise<ProviderResult>;
}

export interface ResolverConfig extends CoreResolveOptions {
  /** First match wins. Put broad fallback providers last. */
  providers: readonly ResolverProvider[];
}

export interface Resolver {
  resolveUrl: (url: string) => Promise<import('./types.js').ConversionResult>;
}

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
    public sourceOutcome: 'failed' | 'blocked' = 'failed',
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
