import type { FastifyBaseLogger } from "fastify";
import { AnthropicModel } from "./agent/anthropic.js";
import type { ChatModel } from "./agent/model.js";
import { OpenAIModel } from "./agent/openai.js";
import type { AppDeps } from "./app.js";
import type { Env } from "./config/env.js";
import type { Db } from "./db/client.js";
import { loadAllProviders } from "./settings/registry.js";
import { SecretBox } from "./settings/secret-box.js";
import { SettingsService } from "./settings/service.js";

export function createModel(env: Env): ChatModel | undefined {
  if (env.AI_PROVIDER === "openai") {
    return env.OPENAI_API_KEY && env.OPENAI_MODEL ? new OpenAIModel(env.OPENAI_API_KEY, env.OPENAI_MODEL) : undefined;
  }
  return env.ANTHROPIC_API_KEY ? new AnthropicModel(env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL) : undefined;
}

export async function createDeps(env: Env, db: Db, log: FastifyBaseLogger): Promise<AppDeps> {
  const settings = new SettingsService(
    db,
    env,
    env.SETTINGS_ENCRYPTION_KEY ? SecretBox.fromString(env.SETTINGS_ENCRYPTION_KEY) : null,
  );
  const deps: AppDeps = {
    env,
    db,
    settings,
    currency: { reporting: await settings.reportingCurrency() },
    model: createModel(env),
  };
  await loadAllProviders(deps, settings, log);
  return deps;
}
