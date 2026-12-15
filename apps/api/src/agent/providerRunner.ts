import { createHash } from "node:crypto"
import { createProviderClient } from "./client"
import {
  PROVIDERS,
  resolveAgentCandidates,
  type AgentCandidate,
  type AgentConfig
} from "./providers"
import type {
  ChatMessage,
  ProviderClient,
  ProviderEvent,
  StreamOptions,
  ToolDefinition
} from "./types"
import { ProviderError } from "./types"

// Every model call runs through this wrapper. A 429 or 503 is retried with
// backoff, the key cools down when retries run out, and the next candidate
// takes over. The caller keeps the compact request, so a fallback never
// replays a full transcript.

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_BASE_DELAY_MS = 1_000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30_000
const DEFAULT_MAX_COOLDOWN_WAIT_MS = 60_000
const DEFAULT_MAX_TOTAL_WAIT_MS = 90_000
const RATE_LIMIT_COOLDOWN_MS = 60_000
const SERVICE_COOLDOWN_MS = 30_000
const DEAD_KEY_COOLDOWN_MS = 5 * 60_000
const MODEL_COOLDOWN_MS = 10 * 60_000
// A capped provider needs enough room left for a useful reply. Anything below
// this is a summary sized request, not a file write.
const MIN_CAPPED_OUTPUT_TOKENS = 512
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const DEAD_KEY_STATUS = new Set([401, 403])
const TRANSIENT_ERRORS = new Set([
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "AbortError",
  "APIUserAbortError",
  "TimeoutError",
  "FetchError"
])

export type SleepFunction = (
  ms: number,
  signal?: AbortSignal
) => Promise<void>

type HeaderReader = {
  get(name: string): string | null
}

type Failure = {
  status?: number
  retryAfterMs?: number
  retryable: boolean
  message: string
}

type RunnerCandidate = {
  config: AgentCandidate
  label: string
  keyScope: string
  modelScope: string
  client: ProviderClient
}

type PreparedCandidate = RunnerCandidate & {
  streamOptions: StreamOptions | undefined
}

export type ProviderRunnerOptions = {
  candidates: AgentCandidate[]
  createClient?: (config: AgentConfig) => ProviderClient
  cooldowns?: ProviderCooldowns
  sleep?: SleepFunction
  now?: () => number
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  streamIdleTimeoutMs?: number
  maxCooldownWaitMs?: number
  maxTotalWaitMs?: number
  log?: (message: string) => void
}

// Cooldown entries use a provider and key fingerprint. Raw keys are never
// stored or logged.
export class ProviderCooldowns {
  private readonly until = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  remaining(key: string): number {
    const deadline = this.until.get(key)

    if (deadline === undefined) return 0

    const remaining = deadline - this.now()

    if (remaining <= 0) {
      this.until.delete(key)
      return 0
    }

    return remaining
  }

  isCooling(key: string): boolean {
    return this.remaining(key) > 0
  }

  cool(key: string, ms: number): void {
    if (ms <= 0) return

    const deadline = this.now() + ms
    const current = this.until.get(key) ?? 0

    if (deadline > current) this.until.set(key, deadline)
  }

  clear(key: string): void {
    this.until.delete(key)
  }
}

export const providerCooldowns = new ProviderCooldowns()

export class ProviderRunner implements ProviderClient {
  private readonly candidates: RunnerCandidate[]
  private readonly cooldowns: ProviderCooldowns
  private readonly sleep: SleepFunction
  private readonly now: () => number
  private readonly maxAttempts: number
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly streamIdleTimeoutMs: number
  private readonly maxCooldownWaitMs: number
  private readonly maxTotalWaitMs: number
  private readonly log: (message: string) => void

  constructor(options: ProviderRunnerOptions) {
    this.cooldowns = options.cooldowns ?? providerCooldowns
    this.sleep = options.sleep ?? abortableSleep
    this.now = options.now ?? Date.now
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    this.maxCooldownWaitMs =
      options.maxCooldownWaitMs ?? DEFAULT_MAX_COOLDOWN_WAIT_MS
    this.maxTotalWaitMs = options.maxTotalWaitMs ?? DEFAULT_MAX_TOTAL_WAIT_MS
    this.log = options.log ?? ((message) => console.warn(message))

    const createClient = options.createClient ?? createProviderClient

    this.candidates = options.candidates.map((config) => {
      const fingerprint = keyFingerprint(config.apiKey)
      const keyScope = `${config.provider}:${fingerprint}`

      return {
        config,
        label: `${PROVIDERS[config.provider].label}/${config.model}`,
        keyScope,
        modelScope: `${keyScope}:${config.model}`,
        client: createClient({
          provider: config.provider,
          model: config.model,
          apiKey: config.apiKey
        })
      }
    })
  }

  async *stream(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: StreamOptions
  ): AsyncGenerator<ProviderEvent> {
    if (this.candidates.length === 0) {
      throw new ProviderError("no model provider is configured")
    }

    const prepared = this.prepareCandidates(messages, tools, options)

    if (prepared.length === 0) {
      throw new ProviderError(
        `the request is too large for the configured providers (${estimateRequestTokens(messages, tools)} input tokens)`
      )
    }

    const failures: string[] = []
    let totalWaited = 0

    while (true) {
      const passFailures: string[] = []

      for (const candidate of prepared) {
        const remaining = Math.max(
          this.cooldowns.remaining(candidate.keyScope),
          this.cooldowns.remaining(candidate.modelScope)
        )

        if (remaining > 0) {
          this.log(
            `${candidate.label} skipped for ${Math.ceil(remaining / 1000)}s`
          )
          continue
        }

        for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
          let emitted = false
          let timedOut = false
          const link = linkAbort(options?.signal)
          let timer: ReturnType<typeof setTimeout> | undefined

          const armTimer = () => {
            if (timer) clearTimeout(timer)
            timer = setTimeout(() => {
              timedOut = true
              link.controller.abort()
            }, this.streamIdleTimeoutMs)
          }

          armTimer()

          try {
            const attemptOptions = {
              ...candidate.streamOptions,
              signal: link.controller.signal
            }

            for await (const event of candidate.client.stream(
              messages,
              tools,
              attemptOptions
            )) {
              emitted = true
              armTimer()
              yield event
            }

            this.cooldowns.clear(candidate.keyScope)
            this.cooldowns.clear(candidate.modelScope)
            return
          } catch (error) {
            if (options?.signal?.aborted) throw error

            const failure = readFailure(error, this.now())

            // A partial turn cannot be replayed without duplicating output.
            if (emitted) {
              throw new ProviderError(
                timedOut
                  ? `${candidate.label} stalled after streaming started`
                  : `${candidate.label} failed after streaming started: ${failure.message}`,
                { cause: error }
              )
            }

            // A provider that never starts a response is unhealthy. Move to
            // the next candidate instead of waiting for the SDK timeout.
            if (timedOut) {
              this.cooldowns.cool(candidate.keyScope, SERVICE_COOLDOWN_MS)
              passFailures.push(
                `${candidate.label}: no response within ${Math.ceil(this.streamIdleTimeoutMs / 1000)}s`
              )
              this.log(
                `${candidate.label} timed out; cooling for ${SERVICE_COOLDOWN_MS / 1000}s`
              )
              break
            }

            if (
              failure.status !== undefined &&
              DEAD_KEY_STATUS.has(failure.status)
            ) {
              this.cooldowns.cool(candidate.keyScope, DEAD_KEY_COOLDOWN_MS)
              passFailures.push(`${candidate.label}: key rejected`)
              this.log(
                `${candidate.label} key rejected; cooling for ${DEAD_KEY_COOLDOWN_MS / 1000}s`
              )
              break
            }

            if (failure.status === 404) {
              this.cooldowns.cool(candidate.modelScope, MODEL_COOLDOWN_MS)
              passFailures.push(`${candidate.label}: model unavailable`)
              this.log(
                `${candidate.label} model unavailable; cooling for ${MODEL_COOLDOWN_MS / 1000}s`
              )
              break
            }

            if (!failure.retryable) throw error

            const delay =
              failure.retryAfterMs ??
              backoffDelay(attempt, this.baseDelayMs, this.maxDelayMs)

            if (attempt >= this.maxAttempts || delay > this.maxDelayMs) {
              const cooldown =
                failure.retryAfterMs ?? cooldownForStatus(failure.status)
              this.cooldowns.cool(candidate.keyScope, cooldown)
              passFailures.push(`${candidate.label}: ${failure.message}`)
              this.log(
                `${candidate.label} cooling for ${Math.ceil(cooldown / 1000)}s`
              )
              break
            }

            this.log(`${candidate.label} retry ${attempt} in ${delay} ms`)
            await this.sleep(delay, options?.signal)
          } finally {
            if (timer) clearTimeout(timer)
            link.cleanup()
          }
        }
      }

      failures.push(...passFailures)

      const nextWait = this.nextCooldownWait(prepared)

      // A short cooldown is a pause, not a failure. A simple build should not
      // die because its only provider is briefly overloaded.
      if (
        nextWait <= this.maxCooldownWaitMs &&
        totalWaited + nextWait <= this.maxTotalWaitMs
      ) {
        this.log(
          `waiting ${Math.ceil(nextWait / 1000)}s for a provider to recover`
        )
        await this.sleep(nextWait, options?.signal)
        totalWaited += nextWait
        continue
      }

      if (failures.length === 0) {
        const seconds = Math.ceil(nextWait / 1000)
        throw new ProviderError(
          `all providers are cooling down; retry in ${seconds}s`
        )
      }

      throw new ProviderError(`all providers failed: ${failures.join("; ")}`)
    }
  }

  private prepareCandidates(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: StreamOptions
  ): PreparedCandidate[] {
    const estimatedInput = estimateRequestTokens(messages, tools)
    const requestedMax = options?.maxTokens
    const prepared: PreparedCandidate[] = []

    for (const candidate of this.candidates) {
      const cap = candidate.config.maxRequestTokens

      if (cap === undefined) {
        prepared.push({ ...candidate, streamOptions: options })
        continue
      }

      const room = cap - estimatedInput

      if (room < MIN_CAPPED_OUTPUT_TOKENS) {
        this.log(
          `${candidate.label} skipped: ${estimatedInput} input tokens leave ${room} for output`
        )
        continue
      }

      // A free tier caps the whole request, not just the prompt. Give the
      // candidate whatever room remains instead of skipping a small request
      // because the default output budget is large.
      const maxTokens =
        requestedMax === undefined ? room : Math.min(requestedMax, room)
      const streamOptions =
        maxTokens === requestedMax ? options : { ...options, maxTokens }

      prepared.push({ ...candidate, streamOptions })
    }

    return prepared
  }

  private nextCooldownWait(candidates: PreparedCandidate[]): number {
    let wait = Number.POSITIVE_INFINITY

    for (const candidate of candidates) {
      const remaining = Math.max(
        this.cooldowns.remaining(candidate.keyScope),
        this.cooldowns.remaining(candidate.modelScope)
      )

      if (remaining > 0) wait = Math.min(wait, remaining)
    }

    return wait
  }
}

export function createReliableProvider(
  env: Record<string, string | undefined> = process.env
): ProviderClient {
  return new ProviderRunner({ candidates: resolveAgentCandidates(env) })
}

// Estimate the request size from characters. The estimate is conservative, so
// a capped provider is skipped before it rejects an oversized request.
export function estimateRequestTokens(
  messages: ChatMessage[],
  tools: ToolDefinition[]
): number {
  let chars = JSON.stringify(tools).length

  for (const message of messages) {
    chars += JSON.stringify(message).length + 8
  }

  return Math.ceil(chars / 4) + 8
}

export function parseRetryAfter(
  value: string | null,
  now: number
): number | undefined {
  if (!value) return undefined

  const seconds = Number(value)

  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000)
  }

  const date = Date.parse(value)

  if (Number.isNaN(date)) return undefined

  return Math.max(0, date - now)
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }

    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(abortReason(signal))
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)

    signal?.addEventListener("abort", onAbort, { once: true })

    // Close the window between the first check and listener registration.
    if (signal?.aborted) onAbort()
  })
}

type LinkedAbort = {
  controller: AbortController
  cleanup: () => void
}

// One attempt needs its own timeout without losing the caller's abort.
function linkAbort(parent?: AbortSignal): LinkedAbort {
  const controller = new AbortController()

  if (!parent) return { controller, cleanup: () => {} }

  if (parent.aborted) {
    controller.abort(parent.reason)
    return { controller, cleanup: () => {} }
  }

  const onAbort = () => controller.abort(parent.reason)
  parent.addEventListener("abort", onAbort, { once: true })

  return {
    controller,
    cleanup: () => parent.removeEventListener("abort", onAbort)
  }
}

function keyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16)
}

function backoffDelay(attempt: number, base: number, max: number): number {
  return Math.min(base * 2 ** (attempt - 1), max)
}

function cooldownForStatus(status: number | undefined): number {
  return status === 429 ? RATE_LIMIT_COOLDOWN_MS : SERVICE_COOLDOWN_MS
}

function readFailure(error: unknown, now: number): Failure {
  const status = findStatus(error)
  const message = error instanceof Error ? error.message : String(error)

  return {
    status,
    retryAfterMs: findRetryAfter(error, now) ?? parseMessageDelay(message),
    retryable:
      (status !== undefined && RETRYABLE_STATUS.has(status)) ||
      (status === undefined && isTransientError(error)),
    message: firstLine(message).slice(0, 200)
  }
}

// Some providers put the wait in the message instead of a Retry-After header.
// Groq writes "please try again in 2.52s".
export function parseMessageDelay(message: string): number | undefined {
  const match = /try again in (\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(message)

  if (!match) return undefined

  const value = Number(match[1])

  if (!Number.isFinite(value)) return undefined

  return Math.ceil(match[2]?.toLowerCase() === "s" ? value * 1000 : value)
}

function findStatus(error: unknown, depth = 0): number | undefined {
  if (depth > 2) return undefined
  if (typeof error !== "object" || error === null) return undefined

  const record = error as {
    status?: unknown
    response?: { status?: unknown }
    cause?: unknown
  }

  if (typeof record.status === "number") return record.status
  if (typeof record.response?.status === "number") {
    return record.response.status
  }

  return findStatus(record.cause, depth + 1)
}

function findRetryAfter(error: unknown, now: number): number | undefined {
  const headers = readHeaders(error)

  if (!headers) return undefined

  return parseRetryAfter(headers.get("retry-after"), now)
}

function readHeaders(error: unknown): HeaderReader | undefined {
  if (typeof error !== "object" || error === null) return undefined

  const headers = (error as { headers?: unknown }).headers

  if (headers instanceof Headers) return headers

  if (typeof headers === "object" && headers !== null) {
    return {
      get(name: string) {
        const record = headers as Record<string, unknown>
        const value = record[name] ?? record[name.toLowerCase()]
        return typeof value === "string" ? value : null
      }
    }
  }

  return undefined
}

function isTransientError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (TRANSIENT_ERRORS.has(error.name)) return true

  return /fetch failed|network|socket hang up|connection (reset|closed)/i.test(
    error.message
  )
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new ProviderError("the build was stopped")
}

function firstLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim().length > 0)
  return (line ?? "provider request failed").trim()
}
