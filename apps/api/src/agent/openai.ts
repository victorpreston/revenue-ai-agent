import OpenAI from "openai";
import type { ChatModel, ModelRequest, ModelResponse, Turn } from "./model.js";

function toMessages(system: string, turns: Turn[]): OpenAI.Chat.ChatCompletionMessageParam[] {
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "system", content: system }];
  for (const turn of turns) {
    if (turn.role === "user") messages.push({ role: "user", content: turn.text });
    else if (turn.role === "assistant") {
      messages.push({
        role: "assistant",
        content: turn.text || null,
        ...(turn.toolCalls.length
          ? {
              tool_calls: turn.toolCalls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      for (const result of turn.results) messages.push({ role: "tool", tool_call_id: result.id, content: result.content });
    }
  }
  return messages;
}

export class OpenAIModel implements ChatModel {
  private readonly client: OpenAI;

  constructor(
    apiKey: string,
    readonly name: string,
  ) {
    this.client = new OpenAI({ apiKey, maxRetries: 2, timeout: 120_000 });
  }

  async respond(request: ModelRequest): Promise<ModelResponse> {
    const completion = await this.client.chat.completions.create(
      {
        model: this.name,
        messages: toMessages(request.system, request.turns),
        tools: request.tools.map((tool) => ({
          type: "function" as const,
          function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        })),
      },
      { signal: request.signal },
    );
    const message = completion.choices[0]?.message;
    const text = message?.content ?? "";
    if (text) request.onText(text);
    const toolCalls: ModelResponse["toolCalls"] = [];
    for (const call of message?.tool_calls ?? []) {
      if (call.type !== "function") continue;
      let input: unknown;
      try {
        input = JSON.parse(call.function.arguments || "{}");
      } catch {
        input = { _unparsed: call.function.arguments };
      }
      toolCalls.push({ id: call.id, name: call.function.name, input });
    }
    return { text, toolCalls };
  }
}
