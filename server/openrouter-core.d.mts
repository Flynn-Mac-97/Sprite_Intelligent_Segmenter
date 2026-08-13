/** Types for the JS provider module, so the Vite config's dynamic import stays typed. */

export declare const DEFAULT_MODEL: string;

export declare function hasEnvApiKey(): boolean;

/** True only when the process opted in with SPRITE_ALLOW_CLIENT_KEY=1. */
export declare function allowsClientKey(): boolean;

export declare function regenerateWithOpenAI(
  body: unknown,
  apiKeyOverride?: string,
): Promise<{ images: { dataUrl: string; revisedPrompt: string | null }[]; model: string }>;
