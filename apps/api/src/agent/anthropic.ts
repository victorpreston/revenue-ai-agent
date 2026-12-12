import Anthropic from "@anthropic-ai/sdk";
import type { ChatModel, ModelRequest, ModelResponse, Turn } from "./model.js";

function toMessages(turns: Turn[]): Anthropic.MessageParam[] {
  return turns.map((turn): Anthropic.MessageParam => {
    switch (turn.role) {
      case "user":
        return { role: "user", content: turn.text };
      case "assistant":
        return {
          role: "assistant",
          content: [
            ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
            ...turn.toolCalls.map((call) => ({
              type: "tool_use" as const,
              id: call.id,
              name: call.name,
              input: call.input as Record<string, unknown>,
            })),
          ],
        };
      case "tool":
        return {
          role: "user",
          content: turn.results.map((result) => ({
            type: "tool_result" as const,
            tool_use_id: result.id,
            content: result.content,
            is_error: result.isError ?? false,
          })),
        };
    }
  });
}

export class AnthropicModel implements ChatModel {
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly name: string,
  ) {
    this.client = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
  }

  async respond(request: ModelRequest): Promise<ModelResponse> {
    const stream = this.client.messages.stream(
      {
        model: this.name,
        max_tokens: 4096,
        system: request.system,
        messages: toMessages(request.turns),
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
        })),
      },
      { signal: request.signal },
    );
    stream.on("text", (delta) => request.onText(delta));
    const message = await stream.finalMessage();
    let text = "";
    const toolCalls: ModelResponse["toolCalls"] = [];
    for (const block of message.content) {
      if (block.type === "text") text += block.text;
      else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    return { text, toolCalls };
  }
}
