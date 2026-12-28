import { OPENAJANG_VERSION, SCHEMA_ID, validateSafe, type OpenAjangEvent } from '@openajang/core';
import {
  assertCompatibleDestination,
  assertCompatibleFallback,
  ClassificationError,
  createProviderRegistry,
  takeFirstSelection,
  type ProviderRegistry,
  type ProviderSelection,
} from './registry.js';
import { SERVICE_AUTHOR } from '../identity.js';
import { fetchPublicPage, TransportError } from './http.js';
import { ProviderError, providerResultSchema } from './provider.js';
import type { ProviderContext, ProviderResult, Resolver, ResolverConfig } from './provider.js';
import type {
  Candidate,
  ConversionResult,
  Issue,
  ModelRun,
  ResultMetadata,
  RetrievedPage,
  Source,
} from './types.js';

const RESULT_FORMAT = 'openajang-resolver-result' as const;
const DEFAULT_PUBLISHER_NAME = SERVICE_AUTHOR;
const PAST_STATUS_CODE = 'past_event_status_unverified';

type AcceptedProviderResult = Exclude<ProviderResult, { outcome: 'declined' }>;

type ClassifyStageOutcome =
  | { ok: true; initialSelection: ProviderSelection }
  | { ok: false; result: ConversionResult };

type FetchAndSelectOutcome =
  | {
      ok: true;
      page: RetrievedPage;
      candidates: Generator<ProviderSelection, void, undefined>;
      selection: ProviderSelection;
    }
  | { ok: false; result: ConversionResult };

type FallbackTransition =
  | { kind: 'accepted'; attempt: ProviderSelection; providerResult: AcceptedProviderResult }
  | { kind: 'next'; attempt: ProviderSelection }
  | { kind: 'exhausted'; attempt: ProviderSelection; declinedBy: string[] }
  | {
      kind: 'error';
      attempt: ProviderSelection;
      sourceOutcome: Source['outcome'];
      code: string;
      message: string;
    };

type FallbackStageOutcome =
  | { ok: true; attempt: ProviderSelection; providerResult: AcceptedProviderResult }
  | { ok: false; result: ConversionResult };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPastStatusIssue(issue: Issue): boolean {
  return issue.code === PAST_STATUS_CODE;
}

// Date-only values count through the end of their day, and values with no
// offset get the widest real offset as slack, so only clearly past events match.
function endInstant(value: unknown): number | null {
  if (!text(value)) return null;
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return ms + 24 * 3_600_000;
  if (/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed)) return ms;
  return ms + 14 * 3_600_000;
}

function isPastScheduled(candidate: Candidate, retrievedAt: string): boolean {
  if (candidate.status !== 'scheduled') return false;
  const end = endInstant(candidate.ends_at) ?? endInstant(candidate.starts_at);
  const now = Date.parse(retrievedAt);
  return end !== null && !Number.isNaN(now) && end < now;
}

function errorCode(error: unknown, fallback: string): string {
  return isRecord(error) && text(error.code) ? error.code : fallback;
}

function errorMessage(error: unknown, fallback: string): string {
  if (isRecord(error) && text(error.message)) return error.message;
  return text(error) ? error : fallback;
}

function failureResult(
  code: string,
  message: string,
  sources: Source[],
  modelRuns: ModelRun[],
  path = '',
): ConversionResult {
  return {
    format: RESULT_FORMAT,
    version: 1,
    sources,
    evidence: [],
    issues: [{ code, path, message, severity: 'blocking' }],
    modelRuns,
    outcome: 'failed',
    error: { code, message },
  };
}

function createLinkedFetcher(
  registry: ProviderRegistry,
  config: ResolverConfig,
): (linkedUrl: string) => Promise<RetrievedPage> {
  return async (linkedUrl: string): Promise<RetrievedPage> => {
    let linked: ProviderSelection;
    try {
      linked = registry.select(linkedUrl);
    } catch (err: unknown) {
      if (err instanceof ClassificationError) {
        throw new TransportError(err.code, err.message);
      }
      throw err;
    }
    if (config.fetchPage) return config.fetchPage(linkedUrl);
    return fetchPublicPage(linkedUrl, {
      validateUrl(hopUrl) {
        assertCompatibleDestination(linked.match, registry.classifyUrl(hopUrl));
      },
    });
  };
}

/**
 * Stage 1: Validate the supplied URL and select the initial matching provider.
 */
function classifyUrlStage(
  registry: ProviderRegistry,
  url: string,
  modelRuns: ModelRun[],
): ClassifyStageOutcome {
  try {
    return { ok: true, initialSelection: registry.select(url) };
  } catch (err: unknown) {
    const code =
      err instanceof ClassificationError
        ? err.code
        : err instanceof ProviderError
          ? err.code
          : 'ERR_INVALID_URL';
    const message = errorMessage(err, 'Invalid URL');
    return {
      ok: false,
      result: failureResult(code, message, [], modelRuns, '/url'),
    };
  }
}

/**
 * Stage 2: Fetch the target page and select the first compatible provider for the final URL.
 */
async function fetchAndSelectStage(
  registry: ProviderRegistry,
  config: ResolverConfig,
  url: string,
  initialSelection: ProviderSelection,
  retrievedAt: string,
  modelRuns: ModelRun[],
): Promise<FetchAndSelectOutcome> {
  try {
    const page = config.fetchPage
      ? await config.fetchPage(url)
      : await fetchPublicPage(url, {
          validateUrl(hopUrl) {
            assertCompatibleDestination(initialSelection.match, registry.classifyUrl(hopUrl));
          },
        });
    const targetUrl = page.finalUrl || initialSelection.match.canonicalUrl;
    const candidates = registry.candidates(targetUrl);
    const selection = takeFirstSelection(candidates, targetUrl);
    assertCompatibleDestination(initialSelection.match, selection.match);
    return { ok: true, page, candidates, selection };
  } catch (err: unknown) {
    const isBlocked =
      (err instanceof TransportError || err instanceof ClassificationError) &&
      (err.code === 'ERR_BLOCKED' || err.code === 'ERR_LOGIN_REQUIRED');
    const code = errorCode(err, 'ERR_FETCH_FAILED');
    const message = errorMessage(err, 'Failed to fetch webpage');
    const sources: Source[] = [
      {
        suppliedUrl: url,
        finalUrl: null,
        platform: initialSelection.match.platform,
        kind: initialSelection.match.kind,
        retrievedAt,
        outcome: isBlocked ? 'blocked' : 'failed',
      },
    ];
    return {
      ok: false,
      result: failureResult(code, message, sources, modelRuns, '/url'),
    };
  }
}

/**
 * Stage 3: Execute the provider fallback state machine over one fetched page.
 * Only an explicit 'declined' result transitions to the next matching provider;
 * extracted, empty, blocked, failed, thrown errors, and malformed results terminate.
 */
async function runProviderFallbackStage(params: {
  url: string;
  page: RetrievedPage;
  initialSelection: ProviderSelection;
  initialAttempt: ProviderSelection;
  candidates: Generator<ProviderSelection, void, undefined>;
  nowFn: () => Date;
  retrievedAt: string;
  fetchLinked: (linkedUrl: string) => Promise<RetrievedPage>;
  recordModelRun: (run: ModelRun) => void;
  modelRuns: ModelRun[];
}): Promise<FallbackStageOutcome> {
  const {
    url,
    page,
    initialSelection,
    initialAttempt,
    candidates,
    nowFn,
    retrievedAt,
    fetchLinked,
    recordModelRun,
    modelRuns,
  } = params;

  const sourceFor = (attempt: ProviderSelection, outcome: Source['outcome']): Source => ({
    suppliedUrl: url,
    finalUrl: page.finalUrl,
    platform: attempt.provider.id,
    kind: attempt.match.kind,
    retrievedAt,
    outcome,
  });

  const stepAttempt = async (
    attempt: ProviderSelection,
    declinedBy: string[],
  ): Promise<FallbackTransition> => {
    const context: ProviderContext = {
      suppliedUrl: url,
      page,
      match: attempt.match,
      now: nowFn,
      fetchLinked,
      recordModelRun,
    };

    let rawProviderResult: unknown;
    try {
      rawProviderResult = await attempt.provider.resolve(context);
    } catch (err: unknown) {
      const sourceOutcome: 'blocked' | 'failed' =
        err instanceof ProviderError && err.sourceOutcome === 'blocked' ? 'blocked' : 'failed';
      return {
        kind: 'error',
        attempt,
        sourceOutcome,
        code: errorCode(err, 'ERR_EXTRACTION_FAILED'),
        message: errorMessage(err, 'Failed to extract event from page'),
      };
    }

    const parsed = providerResultSchema.safeParse(rawProviderResult);
    if (!parsed.success) {
      return {
        kind: 'error',
        attempt,
        sourceOutcome: 'failed',
        code: 'ERR_MALFORMED_PROVIDER_RESULT',
        message: 'Provider returned malformed result',
      };
    }

    const data = parsed.data;
    if (data.outcome !== 'declined') {
      return { kind: 'accepted', attempt, providerResult: data };
    }

    declinedBy.push(attempt.provider.id);
    try {
      const next = candidates.next();
      if (next.done) {
        return { kind: 'exhausted', attempt, declinedBy };
      }
      assertCompatibleFallback(initialSelection.match, next.value.match);
      return { kind: 'next', attempt: next.value };
    } catch (err: unknown) {
      return {
        kind: 'error',
        attempt,
        sourceOutcome: 'failed',
        code: errorCode(err, 'ERR_PROVIDER_MATCH_FAILED'),
        message: errorMessage(err, 'Provider match failed during fallback.'),
      };
    }
  };

  let attempt = initialAttempt;
  const declinedBy: string[] = [];

  for (;;) {
    const transition = await stepAttempt(attempt, declinedBy);
    switch (transition.kind) {
      case 'accepted':
        return {
          ok: true,
          attempt: transition.attempt,
          providerResult: transition.providerResult,
        };
      case 'next':
        attempt = transition.attempt;
        break;
      case 'exhausted':
        return {
          ok: false,
          result: failureResult(
            'ERR_NO_PROVIDER_ACCEPTED',
            `No provider accepted the page; declined by: ${transition.declinedBy.join(', ')}.`,
            [sourceFor(transition.attempt, 'retrieved')],
            modelRuns,
          ),
        };
      case 'error':
        return {
          ok: false,
          result: failureResult(
            transition.code,
            transition.message,
            [sourceFor(transition.attempt, transition.sourceOutcome)],
            modelRuns,
          ),
        };
      default: {
        const exhaustive: never = transition;
        throw new Error(`Unhandled fallback transition: ${String(exhaustive)}`);
      }
    }
  }
}

/**
 * Stage 4: Normalize non-preserved defaults, validate against OpenAjang schema, and emit outcome.
 */
function finalizeCandidateStage(params: {
  url: string;
  page: RetrievedPage;
  attempt: ProviderSelection;
  providerResult: AcceptedProviderResult;
  retrievedAt: string;
  modelRuns: ModelRun[];
}): ConversionResult {
  const { url, page, attempt, providerResult, retrievedAt, modelRuns } = params;

  if (
    providerResult.outcome === 'empty' ||
    providerResult.outcome === 'blocked' ||
    providerResult.outcome === 'failed'
  ) {
    const rawIssues = providerResult.issues ?? [];
    const rawEvidence = providerResult.evidence ?? [];
    const sourceOutcome: Source['outcome'] =
      providerResult.outcome === 'blocked'
        ? 'blocked'
        : providerResult.outcome === 'failed'
          ? 'failed'
          : 'retrieved';

    const sources: Source[] = [
      {
        suppliedUrl: url,
        finalUrl: providerResult.source?.finalUrl ?? page.finalUrl,
        platform: attempt.provider.id,
        kind: attempt.match.kind,
        retrievedAt: providerResult.source?.retrievedAt ?? retrievedAt,
        outcome: sourceOutcome,
      },
    ];

    const firstBlocking = rawIssues.find((issue) => issue.severity === 'blocking');
    const failure = providerResult.error ?? {
      code: firstBlocking?.code ?? 'ERR_NO_EVENT_FOUND',
      message: firstBlocking?.message ?? 'No event identified at target URL',
    };

    const issues = [...rawIssues];
    if (!issues.some((i) => i.code === failure.code)) {
      issues.push({
        code: failure.code,
        path: '',
        message: failure.message,
        severity: 'blocking',
      });
    }

    return {
      format: RESULT_FORMAT,
      version: 1,
      sources,
      evidence: rawEvidence,
      issues,
      modelRuns,
      ...(providerResult.nativeProvenance
        ? { nativeProvenance: providerResult.nativeProvenance }
        : {}),
      ...(providerResult.sourceRelationship
        ? { sourceRelationship: providerResult.sourceRelationship }
        : {}),
      outcome: 'failed',
      error: { code: failure.code, message: failure.message },
    };
  }

  if (providerResult.outcome !== 'extracted') {
    const exhaustive: never = providerResult;
    throw new Error(`Unhandled provider outcome: ${String(exhaustive)}`);
  }

  const rawIssues = providerResult.issues;
  const rawEvidence = providerResult.evidence;

  const sources: Source[] = [
    {
      suppliedUrl: url,
      finalUrl: providerResult.source?.finalUrl ?? page.finalUrl,
      platform: attempt.provider.id,
      kind: attempt.match.kind,
      retrievedAt: providerResult.source?.retrievedAt ?? retrievedAt,
      outcome: 'retrieved',
    },
  ];

  const candidate: Candidate = { ...providerResult.candidate };

  if (!providerResult.preserveDocument) {
    candidate.$schema = candidate.$schema ?? SCHEMA_ID;
    candidate.openajang = candidate.openajang ?? (OPENAJANG_VERSION as OpenAjangEvent['openajang']);
    candidate.type = candidate.type ?? 'event';
    candidate.url = candidate.url ?? page.finalUrl ?? url;
    candidate.updated_at = candidate.updated_at ?? retrievedAt;
    if (!candidate.publisher) {
      candidate.publisher = { name: DEFAULT_PUBLISHER_NAME };
    }
    if (!candidate.status) {
      candidate.status = 'scheduled';
    }
  }

  const validationResult = validateSafe(candidate);

  const validationIssues: Issue[] = (validationResult.errors || []).map((err) => ({
    code: err.code,
    path: err.path.startsWith('/') || err.path === '' ? err.path : `/${err.path}`,
    message: err.message,
    severity: 'blocking',
    params: err.params,
  }));

  const allIssues: Issue[] = [...rawIssues, ...validationIssues];
  if (isPastScheduled(candidate, retrievedAt) && !allIssues.some(isPastStatusIssue)) {
    allIssues.push({
      code: PAST_STATUS_CODE,
      path: '/status',
      message: 'The event is scheduled but its end has passed; the source status is unverified',
      severity: 'warning',
    });
  }

  const metadata: ResultMetadata = {
    format: RESULT_FORMAT,
    version: 1,
    sources,
    evidence: rawEvidence,
    issues: allIssues,
    modelRuns,
    ...(providerResult.nativeProvenance
      ? { nativeProvenance: providerResult.nativeProvenance }
      : {}),
    ...(providerResult.sourceRelationship
      ? { sourceRelationship: providerResult.sourceRelationship }
      : {}),
  };

  const hasBlockingIssues = allIssues.some((i) => i.severity === 'blocking');

  if (validationResult.valid && !hasBlockingIssues && providerResult.eventCount === 1) {
    return {
      ...metadata,
      outcome: 'ready',
      event: validationResult.event as OpenAjangEvent,
    };
  }

  return {
    ...metadata,
    outcome: 'needs_review',
    candidate,
  };
}

/**
 * Run providers over one fetched page. Only an explicit 'declined' result tries the next
 * matching provider; every other outcome, thrown error, or malformed result stops here.
 */
export function createResolver(config: ResolverConfig): Resolver {
  const registry = createProviderRegistry(config.providers);
  const fetchLinked = createLinkedFetcher(registry, config);

  async function resolveUrl(url: string): Promise<ConversionResult> {
    const nowFn = config.now ?? (() => new Date());
    const retrievedAt = nowFn().toISOString();
    const modelRuns: ModelRun[] = [];
    const recordModelRun = (run: ModelRun) => {
      if (!isRecord(run) || !text(run.provider) || !text(run.model)) {
        throw new ProviderError(
          'ERR_INVALID_MODEL_RUN',
          'Model attempts need a provider and model name.',
        );
      }
      modelRuns.push({ ...run });
    };

    const classified = classifyUrlStage(registry, url, modelRuns);
    if (!classified.ok) return classified.result;

    const fetched = await fetchAndSelectStage(
      registry,
      config,
      url,
      classified.initialSelection,
      retrievedAt,
      modelRuns,
    );
    if (!fetched.ok) return fetched.result;

    const fallback = await runProviderFallbackStage({
      url,
      page: fetched.page,
      initialSelection: classified.initialSelection,
      initialAttempt: fetched.selection,
      candidates: fetched.candidates,
      nowFn,
      retrievedAt,
      fetchLinked,
      recordModelRun,
      modelRuns,
    });
    if (!fallback.ok) return fallback.result;

    return finalizeCandidateStage({
      url,
      page: fetched.page,
      attempt: fallback.attempt,
      providerResult: fallback.providerResult,
      retrievedAt,
      modelRuns,
    });
  }

  return { resolveUrl };
}

export {
  ProviderError,
  toProviderResult,
  providerResultSchema,
  issueSchema,
  fieldEvidenceSchema,
  providerSourceSchema,
  providerErrorSchema,
} from './provider.js';
export type {
  ResolverProvider,
  ProviderMatch,
  ProviderContext,
  ProviderResult,
  ProviderResultExtracted,
  ProviderResultEmpty,
  ProviderResultBlocked,
  ProviderResultFailed,
  ProviderResultDeclined,
  ProviderSourceMetadata,
  ToProviderResultOptions,
  ResolverConfig,
  Resolver,
  RedirectPolicy,
} from './provider.js';
