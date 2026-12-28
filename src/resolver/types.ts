import type { OpenAjangEvent } from '@openajang/core';
import type {
  ResolverOptions,
  ResolvedEvent,
  RetrievalProvenance,
  SourceRelationship,
} from '@openajang/resolver';

export type DeepPartial<T> = T extends readonly (infer U)[]
  ? DeepPartial<U>[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;
export type Candidate = DeepPartial<OpenAjangEvent>;
/** Stable provider ID. Built-in IDs are luma, facebook, ics, native, and website. */
export type Platform = string;
export type InputKind = string;

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high';
export type ReasoningSetting = 'default' | 'off' | ReasoningEffort;

export interface OpenRouterProviderRouting {
  /** Provider slugs in priority order. A manual order overrides OpenRouter sticky routing. */
  order?: string[];
  /** Whether OpenRouter may use another provider when the ordered one is unavailable. Defaults to true. */
  allowFallbacks?: boolean;
}

export interface OpenRouterConfig {
  apiKey: string;
  model: string;
  fetch?: typeof globalThis.fetch;
  reasoning?: ReasoningSetting;
  provider?: OpenRouterProviderRouting;
  /** Output cap sent as max_completion_tokens. Defaults to 4096. */
  maxCompletionTokens?: number;
  /** Optional Decisions API model for shadow classification of Facebook posts. */
  classifierModel?: string;
}

/** Only fields present in the OpenRouter response are recorded. */
export interface ModelRunUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  cost?: number;
  /** Upstream provider that served the request, when the response names it. */
  provider?: string;
}

/** Response facts kept for a failed model call. Never holds raw content or reasoning. */
export interface ModelRunDiagnostics {
  finish_reason?: string;
  /** Upstream provider named at the response top level, when one was returned. */
  upstream_provider?: string;
  /** Length in characters of choices[0].message.content. */
  content_length?: number;
  contentTruncatedByLength?: boolean;
}

export interface ModelRun extends ModelRunDiagnostics {
  provider: string;
  model: string;
  usage?: ModelRunUsage;
  classification?: {
    choice: 'event' | 'not_event' | 'uncertain';
    confidence: number;
    probabilities: { event: number; not_event: number; uncertain: number };
  };
  /** Additional observational labels; these do not assert event identity. */
  post_classification?: {
    schema_version: 1;
    post_type: {
      choice: 'announcement' | 'update' | 'recap' | 'participation' | 'other' | 'uncertain';
      confidence: number;
      probabilities: Record<
        'announcement' | 'update' | 'recap' | 'participation' | 'other' | 'uncertain',
        number
      >;
    };
    event_scope: {
      choice: 'single_event' | 'multiple_events' | 'none' | 'uncertain';
      confidence: number;
      probabilities: Record<'single_event' | 'multiple_events' | 'none' | 'uncertain', number>;
    };
    /** Observational relationship to an event program, not proof of shared identity. */
    event_role?: {
      choice: 'parent_event' | 'session' | 'not_applicable' | 'uncertain';
      confidence: number;
      probabilities: Record<'parent_event' | 'session' | 'not_applicable' | 'uncertain', number>;
    };
  };
  classification_error?: string;
}
export interface Issue {
  code: string;
  path: string;
  message: string;
  severity: 'warning' | 'blocking';
  params?: Record<string, unknown>;
}
export interface FieldEvidence {
  path: string;
  sourceIndex: number;
  locator: string;
  excerpt: string;
  method: 'structured' | 'text' | 'model';
}
export interface Source {
  suppliedUrl: string;
  finalUrl: string | null;
  platform: Platform;
  kind: InputKind;
  retrievedAt: string;
  outcome: 'retrieved' | 'blocked' | 'failed';
}
export interface Extraction {
  candidate: Candidate;
  issues: Issue[];
  evidence: FieldEvidence[];
  eventCount: number;
}
export interface ResultMetadata {
  format: 'openajang-resolver-result';
  version: 1;
  sources: Source[];
  evidence: FieldEvidence[];
  issues: Issue[];
  modelRuns: ModelRun[];
  nativeProvenance?: RetrievalProvenance;
  sourceRelationship?: SourceRelationship;
}
export type ConversionResult = ResultMetadata &
  (
    | { outcome: 'ready'; event: OpenAjangEvent }
    | { outcome: 'needs_review'; candidate: Candidate }
    | { outcome: 'failed'; error: { code: string; message: string } }
  );
export interface RetrievedPage {
  html: string;
  finalUrl: string;
  contentType?: string;
}
export type PageFetcher = (url: string) => Promise<RetrievedPage>;
export interface CoreResolveOptions {
  fetchPage?: PageFetcher;
  now?: () => Date;
}
/** Options for the default convenience resolver and its built-in adapters. */
export interface ResolveOptions extends CoreResolveOptions {
  /** A trusted replacement for the SDK resolver, useful for isolated tests. */
  nativeResolver?: (url: string, options: ResolverOptions) => Promise<ResolvedEvent>;
  openrouter?: OpenRouterConfig;
}
