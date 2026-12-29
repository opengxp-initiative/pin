import { createExtensionRuntime, type ResourceLoader } from '@earendil-works/pi-coding-agent';
import { systemPrompt } from './prompts.ts';

/** Pi resource loader with every ambient source empty; only the Pin system prompt is supplied. */
export class PinResources implements ResourceLoader {
  private readonly prompt: string;

  constructor(preset: string, instructions: string | undefined, maxOutputTokens: number) {
    this.prompt = systemPrompt(preset, instructions, maxOutputTokens);
  }

  getExtensions() {
    return { extensions: [], errors: [], runtime: createExtensionRuntime() };
  }
  getSkills() {
    return { skills: [], diagnostics: [] };
  }
  getPrompts() {
    return { prompts: [], diagnostics: [] };
  }
  getThemes() {
    return { themes: [], diagnostics: [] };
  }
  getAgentsFiles() {
    return { agentsFiles: [] };
  }
  getSystemPrompt() {
    return this.prompt;
  }
  getSystemPromptSource() {
    return undefined;
  }
  getAppendSystemPrompt() {
    return [];
  }
  getAppendSystemPromptSources() {
    return [];
  }
  extendResources() {}
  async reload() {}
}
