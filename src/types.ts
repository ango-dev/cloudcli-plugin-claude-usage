/**
 * CloudCLI Plugin API type definitions.
 *
 * These types describe the API object passed to your plugin's mount() function
 * by the CloudCLI UI host. Copy this file into your own plugin to get full
 * type-safety and editor autocomplete.
 */

/** Current application context provided to the plugin. */
export interface PluginContext {
  /** Active UI theme. */
  theme: 'dark' | 'light';
  /** Currently selected project, or null if none. */
  project: { name: string; path: string } | null;
  /** Currently active session, or null if none. */
  session: { id: string; title: string } | null;
}

/** The API object received in mount(container, api). */
export interface PluginAPI {
  /** Current context snapshot (always returns the latest values). */
  readonly context: PluginContext;

  /**
   * Subscribe to context changes (theme, project, session).
   * @returns An unsubscribe function.
   */
  onContextChange(callback: (ctx: PluginContext) => void): () => void;

  /**
   * Call the plugin's backend server through the host proxy.
   * @param method  HTTP method (GET, POST, PUT, DELETE, etc.)
   * @param path    Request path on the plugin server (leading "/" is optional)
   * @param body    Optional JSON-serializable request body
   * @returns Parsed JSON response from the server
   */
  rpc(method: string, path: string, body?: unknown): Promise<unknown>;

  /**
   * Project and session actions newer hosts add (feature-detect them: older
   * hosts lack the functions). This plugin does not use them.
   */
  archiveProject?(projectPath: string): Promise<{ ok: boolean; error?: string }>;
  deleteProject?(projectPath: string): Promise<{ ok: boolean; error?: string }>;
  archiveSession?(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  deleteSession?(sessionId: string): Promise<{ ok: boolean; error?: string }>;
}

/** Shape a plugin entry module must satisfy. */
export interface PluginModule {
  mount(container: HTMLElement, api: PluginAPI): void | Promise<void>;
  unmount?(container: HTMLElement): void;
  /**
   * Chat rows for the tools named in the manifest's `toolRenderers`; hosts
   * that support it look for this export. Not used by this plugin.
   */
  renderTool?: unknown;
}
