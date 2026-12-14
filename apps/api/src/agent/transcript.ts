import { asc, eq } from "drizzle-orm"
import { agentBuild, agentMessage, db } from "@repo/db"
import type {
  AssistantContent,
  ChatMessage,
  FinishReason,
  ToolCall,
  ToolResult,
  Usage
} from "./types"

// The database is the longterm memory for a project. Each build gets a row,
// and every complete turn is saved so a reload can rebuild the same conversation.

export type BuildStatus = "running" | "done" | "error" | "stopped"

export type NewBuild = {
  projectId: string
  prompt: string
}

export type BuildFinish = {
  buildId: string
  status: BuildStatus
  finishReason?: FinishReason
  error?: string
  usage?: Usage
}

export type MessageBatch = {
  buildId: string
  projectId: string
  messages: ChatMessage[]
}

export type TranscriptStore = {
  createBuild(input: NewBuild): Promise<{ id: string }>
  appendMessages(input: MessageBatch): Promise<void>
  updateUsage(buildId: string, usage: Usage): Promise<void>
  finishBuild(input: BuildFinish): Promise<void>
  loadHistory(projectId: string): Promise<ChatMessage[]>
}

export class TranscriptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TranscriptError"
  }
}

// The real store. Keeping it behind an interface lets tests run the build
// wrapper without a database and keeps SQL out of the agent loop.
export const postgresTranscripts: TranscriptStore = {
  async createBuild(input) {
    const [row] = await db
      .insert(agentBuild)
      .values({ projectId: input.projectId, prompt: input.prompt }).returning({ id: agentBuild.id })

    if (!row) throw new TranscriptError("could not create build row")

    return row
  },

  async appendMessages(input) {
    if (input.messages.length === 0) return

    await db.insert(agentMessage).values(
      input.messages.map((message) => ({
        buildId: input.buildId,
        projectId: input.projectId,
        role: message.role,
        content: message.content
      }))
    )
  },

  async updateUsage(buildId, usage) {
    await db
      .update(agentBuild)
      .set({
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens
      }).where(eq(agentBuild.id, buildId))
  },

  async finishBuild(input) {
    await db
      .update(agentBuild)
      .set({
        status: input.status,
        finishReason: input.finishReason ?? null,
        error: input.error ?? null,
        ...(input.usage
          ? {
              promptTokens: input.usage.promptTokens,
              completionTokens: input.usage.completionTokens
            }
          : {})
      })
      .where(eq(agentBuild.id, input.buildId))
  },

  async loadHistory(projectId) {
    const rows = await db
      .select({
        role: agentMessage.role,
        content: agentMessage.content
      })
      .from(agentMessage)
      .where(eq(agentMessage.projectId, projectId))
      .orderBy(asc(agentMessage.seq))

    return rows.map((row) => toChatMessage(row.role, row.content))
  }
}

// Stored JSON is trusted less than live data. A bad row should fail loudly
// instead of being sent to a provider as a half formed message.
export function toChatMessage(role: string, content: unknown): ChatMessage {
  switch (role) {
    case "system":
    case "user":
      if (typeof content !== "string") throw invalid("text", role)
      return { role, content }

    case "assistant":
      return { role, content: parseAssistant(content)}

    case "tool":
      return { role, content: parseToolResults(content)}

    default:
      throw new TranscriptError(`unknown message role "${role}"`)
  }
}

function parseAssistant(value: unknown): string | AssistantContent {
  if (typeof value === "string") return value

  if (!isRecord(value)) throw invalid("assistant", "assistant")
  if (typeof value["text"] !== "string") throw invalid("assistant", "assistant")
  if (typeof value["reasoning"] !== "string") {
    throw invalid("assistant", "assistant")
  }
  if (!Array.isArray(value["toolCalls"])) 
    {
    throw invalid("assistant", "assistant")
  }

  return {
    text: value["text"],
    reasoning: value["reasoning"],
    toolCalls: value["toolCalls"].map(parseToolCall)
  }
}

function parseToolCall(value: unknown): ToolCall {
  if (!isRecord(value)) throw invalid("tool call", "assistant")
  if (typeof value["id"] !== "string") throw invalid("tool call", "assistant")
  if (typeof value["name"] !== "string") throw invalid("tool call", "assistant")
  if (!isRecord(value["arguments"])) throw invalid("tool call", "assistant")

  const call: ToolCall = {
    id: value["id"],
    name: value["name"],
    arguments: value["arguments"]
  }

  if (value["providerData"] !== undefined) {
    call.providerData = value["providerData"]
  }

  return call
}

function parseToolResults(value: unknown): ToolResult[] {
  if (!Array.isArray(value)) throw invalid("tool", "tool")

  return value.map((item) => {
    if (!isRecord(item)) throw invalid("tool", "tool")
    if (typeof item["id"] !== "string") throw invalid("tool", "tool")
    if (typeof item["content"] !== "string") throw invalid("tool", "tool")
    if (typeof item["ok"] !== "boolean") throw invalid("tool", "tool")


    return { id: item["id"], content: item["content"], ok: item["ok"] }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalid(shape: string, role: string): TranscriptError {
  return new TranscriptError(`stored ${role} message is not a valid ${shape}`)
}
