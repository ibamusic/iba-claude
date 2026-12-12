// OpenCode side of this repository's Claude Code plugins. It reads the plugin folders that
// `.claude-plugin/marketplace.json` lists and registers what they hold, without copying any of it:
// skills, commands, agents, MCP servers, and the hooks OpenCode has a matching hook point for. The
// Claude files stay the only source; editing them reloads OpenCode. See README.md beside this file.
// Self-contained on purpose (Node built-ins only), so the repository needs no OpenCode packages.
import { exec, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Claude tool name -> OpenCode tool (permission action), for agent `tools` lists. */
const TOOL_ACTIONS: Record<string, string> = {
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Grep: 'grep',
  Glob: 'glob',
  LS: 'glob',
  Bash: 'shell',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
  Task: 'subagent',
  Agent: 'subagent',
  TodoWrite: 'todowrite',
  Skill: 'skill',
  AskUserQuestion: 'question',
};

/** Hook events with an OpenCode hook point. Others are listed by `inventory()` as not bridged. */
const BRIDGED_EVENTS = new Set(['PreToolUse', 'SessionStart']);

const MARKETPLACE = readJson(path.join(REPO, '.claude-plugin', 'marketplace.json'));

const plugin = {
  id: `claude-plugins.${typeof MARKETPLACE?.name === 'string' ? MARKETPLACE.name : path.basename(REPO)}`,
  async setup(ctx: Context) {
    const options = readOptions(ctx.options);
    const state = { plugins: loadAll(options) };
    for (const plugin of state.plugins) for (const problem of plugin.problems) console.warn(problem);

    const sessionDirectory = async (sessionID: string) => {
      const session = (await ctx.session.get({ sessionID }).catch(() => undefined)) as
        { location?: { directory?: string }; directory?: string } | undefined;
      return session?.location?.directory ?? session?.directory ?? ctx.location.directory;
    };

    const registrations: Registration[] = [
      await ctx.skill.transform((editor) => {
        for (const skill of state.plugins.flatMap((plugin) => plugin.skills)) {
          if (editor.get(skill.id)) continue;
          editor.add(skill);
        }
      }),
      await ctx.command.transform((editor) => {
        for (const command of state.plugins.flatMap((plugin) => plugin.commands)) {
          editor.add({
            name: command.name,
            ...(command.description ? { description: command.description } : {}),
            execute: async (input) => {
              const cwd = await sessionDirectory(input.sessionID);
              const text = await renderCommand(command.template, input.prompt.text ?? '', cwd);
              await ctx.session.prompt({
                ...input.prompt,
                sessionID: input.sessionID,
                text,
                delivery: input.delivery,
              });
            },
          });
        }
      }),
      await ctx.agent.transform((editor) => {
        for (const agent of state.plugins.flatMap((plugin) => plugin.agents)) {
          editor.update(agent.id, (target) => {
            target.name = agent.id;
            target.mode = 'subagent';
            target.hidden = false;
            target.system = agent.system;
            if (agent.description) target.description = agent.description;
            if (agent.model) target.model = { ...agent.model };
            if (agent.steps) target.steps = agent.steps;
            // Narrower rules for allowed tools (such as asking before reading `.env`) still apply after the allow-list.
            const narrower = target.permissions.filter(
              (rule) =>
                rule.resource !== '*' &&
                agent.permissions.some((item) => item.effect === 'allow' && item.action === rule.action),
            );
            target.permissions.push(...agent.permissions, ...narrower);
          });
        }
      }),
      await ctx.mcp.transform((editor) => {
        if (!options.mcp) return;
        for (const [name, server] of state.plugins.flatMap((plugin) => Object.entries(plugin.mcp))) {
          if (!editor.get(name)) editor.set(name, server);
        }
      }),
    ];

    const hooks = (event: string) =>
      options.hooks ? state.plugins.flatMap((plugin) => plugin.hooks.filter((hook) => hook.event === event)) : [];

    // PreToolUse: Claude's hook gets the Claude form of the call; exit 2 or a `deny` decision refuses it.
    registrations.push(
      await ctx.tool.hook('execute.before', async (event) => {
        const before = hooks('PreToolUse');
        if (!before.length) return;
        const base = await sessionDirectory(event.sessionID);
        const input = (event.input ?? {}) as Record<string, unknown>;
        const cwd = typeof input.workdir === 'string' ? path.resolve(base, input.workdir) : base;
        for (const call of claudeCalls(event.tool, input, cwd)) {
          for (const hook of before.filter((item) => matches(item.matcher, call.tool_name))) {
            const result = await runHook(hook, {
              hook_event_name: 'PreToolUse',
              session_id: event.sessionID,
              cwd,
              ...call,
            });
            const refusal = refusalOf(result);
            if (refusal) throw new Error(refusal);
          }
        }
      }),
    );

    // SessionStart: what the hook prints reaches the model as a session instruction entry.
    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ['session.created'], signal: controller.signal })) {
        const data = (event.data ?? {}) as {
          sessionID?: string;
          parentID?: string;
          location?: { directory?: string };
        };
        const start = hooks('SessionStart');
        if (!data.sessionID || data.parentID || !start.length) continue;
        const cwd = data.location?.directory ?? ctx.location.directory;
        if (path.resolve(cwd) !== path.resolve(ctx.location.directory)) continue;
        const parts: string[] = [];
        for (const hook of start) {
          const result = await runHook(hook, {
            hook_event_name: 'SessionStart',
            source: 'startup',
            session_id: data.sessionID,
            cwd,
          });
          const context = contextOf(result);
          if (context) parts.push(context);
        }
        if (!parts.length) continue;
        await ctx.session.instructions.entry
          .put({ sessionID: data.sessionID, key: 'claude-plugins.session-start', value: parts.join('\n\n') })
          .catch((error: unknown) => console.warn('claude-plugins: SessionStart output not attached', error));
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn('claude-plugins: session events stopped', error);
    });

    // An edit to the Claude plugin reloads its skills, commands, agents and servers.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watchers = state.plugins
      .map((plugin) => {
        try {
          return watch(plugin.root, { recursive: true, persistent: false }, () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              state.plugins = loadAll(options);
              void Promise.all([ctx.skill.reload(), ctx.command.reload(), ctx.agent.reload(), ctx.mcp.reload()]);
            }, 300);
          });
        } catch {
          return undefined; // not watchable here: changes load on the next start
        }
      })
      .filter((item): item is FSWatcher => item !== undefined);

    return async () => {
      controller.abort();
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      await Promise.all(registrations.map((item) => item.dispose().catch(() => {})));
    };
  },
};

export default plugin;

/** Every Claude plugin piece and its OpenCode mapping: `node opencode/index.ts` (or bun) prints it. */
export function inventory() {
  return loadAll(readOptions({})).map((plugin) => ({
    plugin: plugin.name,
    root: path.relative(REPO, plugin.root),
    skills: plugin.skills.map((skill) => skill.id),
    commands: plugin.commands.map((command) => '/' + command.name),
    agents: plugin.agents.map((agent) => agent.id),
    mcp: Object.keys(plugin.mcp),
    hooks: plugin.hooks.map((hook) => `${hook.event}${hook.matcher ? ` (${hook.matcher})` : ''}: bridged`),
    notBridged: plugin.unbridged,
    problems: plugin.problems,
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(inventory(), null, 2));

// --- Reading the Claude plugins -------------------------------------------------------------------

function loadAll(options: Options): LoadedPlugin[] {
  const marketplace = readJson(path.join(REPO, '.claude-plugin', 'marketplace.json'));
  const entries = Array.isArray(marketplace?.plugins) ? marketplace.plugins : [];
  return entries.flatMap((entry: unknown) => {
    const item = record(entry);
    if (typeof item?.name !== 'string' || typeof item.source !== 'string') return [];
    if (options.plugins && !options.plugins.includes(item.name)) return [];
    const root = path.resolve(REPO, item.source);
    return existsSync(root) ? [loadPlugin(root, item.name, options)] : [];
  });
}

function loadPlugin(root: string, fallbackName: string, options: Options): LoadedPlugin {
  const manifest = readJson(path.join(root, '.claude-plugin', 'plugin.json')) ?? {};
  const name = typeof manifest.name === 'string' ? manifest.name : fallbackName;
  const problems: string[] = [];
  const expand = (text: string) => text.replaceAll('${CLAUDE_PLUGIN_ROOT}', root);
  const dirs = (key: string, fallback: string) =>
    [fallback, ...strings(manifest[key])].map((dir) => path.resolve(root, dir)).filter(isDirectory);

  const skills = [...new Set(dirs('skills', 'skills'))].flatMap((dir) =>
    readdirSync(dir)
      .sort()
      .map((folder) => path.join(dir, folder, 'SKILL.md'))
      .filter((file) => existsSync(file))
      .map((file) => {
        const parsed = frontmatter(readFileSync(file, 'utf8'));
        const skillName = parsed.data.name ?? path.basename(path.dirname(file));
        return {
          id: `${name}:${skillName}`,
          name: skillName,
          ...(parsed.data.description ? { description: parsed.data.description } : {}),
          ...(parsed.data['disable-model-invocation'] === 'true' ? { autoinvoke: false } : {}),
          path: file,
          content: translate(expand(parsed.body)),
        };
      }),
  );

  const commands = [...new Set(dirs('commands', 'commands'))].flatMap((dir) =>
    markdownFiles(dir).map((file) => {
      const parsed = frontmatter(readFileSync(file, 'utf8'));
      return {
        name: path.relative(dir, file).replace(/\.md$/, '').split(path.sep).join(':'),
        description: parsed.data.description,
        template: translate(expand(parsed.body)),
      };
    }),
  );

  const agents = [...new Set(dirs('agents', 'agents'))].flatMap((dir) =>
    markdownFiles(dir).map((file) => {
      const parsed = frontmatter(readFileSync(file, 'utf8'));
      const agentName = parsed.data.name ?? path.basename(file, '.md');
      const tools = (parsed.data.tools ?? '')
        .split(',')
        .map((tool) => tool.trim())
        .filter(Boolean);
      const actions = [...new Set(tools.map(toolAction).filter((item): item is string => !!item))];
      const model =
        options.models[parsed.data.model ?? ''] ?? (parsed.data.model?.includes('/') ? parsed.data.model : undefined);
      const steps = Number(parsed.data.maxTurns);
      return {
        id: `${name}:${agentName}`,
        description: parsed.data.description,
        system: translate(expand(parsed.body)),
        ...(model
          ? { model: { providerID: model.slice(0, model.indexOf('/')), id: model.slice(model.indexOf('/') + 1) } }
          : {}),
        ...(Number.isInteger(steps) && steps > 0 ? { steps } : {}),
        // A `tools` list is an allow-list, as in Claude Code; without one the agent keeps every tool.
        permissions: tools.length
          ? [
              { action: '*', resource: '*', effect: 'deny' as const },
              ...actions.map((action) => ({ action, resource: '*', effect: 'allow' as const })),
            ]
          : [],
      };
    }),
  );

  const declared =
    typeof manifest.mcpServers === 'string'
      ? record(readJson(path.resolve(root, manifest.mcpServers))?.mcpServers)
      : (record(manifest.mcpServers) ?? record(readJson(path.join(root, '.mcp.json'))?.mcpServers));
  const mcp = Object.fromEntries(
    Object.entries(declared ?? {}).flatMap(([server, entry]) => {
      const converted = toOpenCodeServer(entry, root);
      if (!converted) problems.push(`claude-plugins: ${name}: MCP server ${server} has no OpenCode form; skipped`);
      return converted ? [[server, converted] as const] : [];
    }),
  );

  const hookConfig =
    typeof manifest.hooks === 'string'
      ? readJson(path.resolve(root, manifest.hooks))
      : (record(manifest.hooks) ?? readJson(path.join(root, 'hooks', 'hooks.json')));
  const allHooks = Object.entries(record(hookConfig?.hooks) ?? {}).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((group: unknown) => {
      const item = record(group);
      const matcher = typeof item?.matcher === 'string' ? item.matcher : undefined;
      return (Array.isArray(item?.hooks) ? item.hooks : []).flatMap((hook: unknown) => {
        const value = record(hook);
        if (value?.type !== 'command' || typeof value.command !== 'string') return [];
        const timeout = typeof value.timeout === 'number' ? value.timeout * 1000 : 60_000;
        return [{ event, matcher, command: value.command, timeoutMs: timeout, root }];
      });
    }),
  );
  return {
    name,
    root,
    skills,
    commands,
    agents,
    mcp,
    hooks: allHooks.filter((hook) => BRIDGED_EVENTS.has(hook.event)),
    unbridged: allHooks
      .filter((hook) => !BRIDGED_EVENTS.has(hook.event))
      .map((hook) => `${hook.event}${hook.matcher ? ` (${hook.matcher})` : ''}: ${hook.command}`),
    problems,
  };
}

/** A Claude `.mcp.json` entry in OpenCode's shape: `http`/`sse` -> remote (OAuth as OpenCode does it), `stdio` -> local. */
function toOpenCodeServer(entry: unknown, root: string): McpServer | undefined {
  const value = record(entry);
  if (!value) return undefined;
  const expand = (text: string) =>
    text
      .replaceAll('${CLAUDE_PLUGIN_ROOT}', root)
      .replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
        (_match, key: string, fallback?: string) => process.env[key] ?? fallback ?? '',
      );
  const map = (input: unknown) => {
    const source = record(input);
    return source
      ? Object.fromEntries(Object.entries(source).map(([key, item]) => [key, expand(String(item))]))
      : undefined;
  };
  const type = typeof value.type === 'string' ? value.type : undefined;
  if (typeof value.url === 'string' && (!type || ['http', 'sse', 'streamable-http'].includes(type))) {
    const headers = map(value.headers);
    return { type: 'remote', url: expand(value.url), ...(headers ? { headers } : {}) };
  }
  if (typeof value.command === 'string' && (!type || type === 'stdio')) {
    const args = Array.isArray(value.args) ? value.args.map((arg: unknown) => expand(String(arg))) : [];
    const environment = map(value.env);
    return { type: 'local', command: [expand(value.command), ...args], ...(environment ? { environment } : {}) };
  }
  return undefined;
}

// --- Commands ---------------------------------------------------------------------------------------

/** Renders a command body like Claude Code: !`cmd` lines run first (so typed text never reaches a shell), then arguments. */
async function renderCommand(template: string, args: string, cwd: string) {
  const outputs = await Promise.all(
    [...template.matchAll(/!`([^`]+)`/g)].map(
      (match) =>
        new Promise<string>((resolve) =>
          exec(match[1], { cwd, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) =>
            resolve(`${stdout}${stderr}`.trimEnd() || (error ? `(exit ${error.code ?? '?'})` : '')),
          ),
        ),
    ),
  );
  const words = args.trim() ? args.trim().split(/\s+/) : [];
  let index = 0;
  return template
    .replace(/!`([^`]+)`/g, () => outputs[index++] ?? '')
    .replaceAll('$ARGUMENTS', args.trim())
    .replace(/\$(\d+)\b/g, (_match, position: string) => words[Number(position) - 1] ?? '');
}

/** Claude's MCP tool names (`mcp__server__tool`) as OpenCode names them (`server_tool`). */
function translate(text: string) {
  return text.replace(
    /\bmcp__([A-Za-z0-9-]+)__([A-Za-z0-9_-]+)/g,
    (_match, server: string, tool: string) => `${server}_${tool}`,
  );
}

function toolAction(name: string) {
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(name);
  return TOOL_ACTIONS[name] ?? (mcp ? `${mcp[1]}_${mcp[2]}` : undefined);
}

// --- Hooks ------------------------------------------------------------------------------------------

/** The Claude tool call(s) an OpenCode tool call stands for, as Claude's hooks receive them. */
function claudeCalls(tool: string, input: Record<string, unknown>, cwd: string) {
  const file = (value: unknown) => (typeof value === 'string' && value ? path.resolve(cwd, value) : undefined);
  const target = file(input.path ?? input.filePath ?? input.file_path);
  if (tool === 'shell' && typeof input.command === 'string')
    return [{ tool_name: 'Bash', tool_input: { command: input.command } }];
  if ((tool === 'edit' || tool === 'write') && target)
    return [{ tool_name: tool === 'edit' ? 'Edit' : 'Write', tool_input: { file_path: target } }];
  if (tool === 'read' && target) return [{ tool_name: 'Read', tool_input: { file_path: target } }];
  if ((tool === 'grep' || tool === 'glob') && typeof input.pattern === 'string')
    return [
      {
        tool_name: tool === 'grep' ? 'Grep' : 'Glob',
        tool_input: { pattern: input.pattern, ...(target ? { path: target } : {}) },
      },
    ];
  if (tool === 'patch' && typeof input.patchText === 'string')
    return [...input.patchText.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)]
      .map((match) => file(match[1]))
      .filter((item): item is string => !!item)
      .map((item) => ({ tool_name: 'Edit', tool_input: { file_path: item } }));
  return [];
}

function matches(matcher: string | undefined, toolName: string) {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

/** Runs a hook command with the stdin JSON and environment Claude Code gives it. A hook that fails to run fails open. */
function runHook(hook: Hook, payload: Record<string, unknown>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
    const child = spawn(hook.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', hook.root), {
      shell: true,
      cwd,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: hook.root, CLAUDE_PROJECT_DIR: cwd, CLAUDE_PLUGIN_HOST: 'opencode' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), hook.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', () => resolve({ code: null, stdout, stderr }));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function refusalOf(result: { code: number | null; stdout: string; stderr: string }) {
  if (result.code === 2) return result.stderr.trim() || 'Blocked by a plugin hook.';
  if (result.code !== 0) return undefined;
  const output = parseJson(result.stdout.trim());
  const specific = record(output?.hookSpecificOutput);
  if (specific?.permissionDecision === 'deny')
    return String(specific.permissionDecisionReason ?? 'Blocked by a plugin hook.');
  if (output?.decision === 'block') return String(output.reason ?? 'Blocked by a plugin hook.');
  return undefined;
}

function contextOf(result: { code: number | null; stdout: string }) {
  const out = result.stdout.trim();
  if (result.code !== 0 || !out) return undefined;
  const parsed = parseJson(out);
  if (!parsed) return out; // plain SessionStart stdout is context, as in Claude Code
  const context = record(parsed.hookSpecificOutput)?.additionalContext;
  return typeof context === 'string' ? context : undefined;
}

// --- Small helpers ----------------------------------------------------------------------------------

function readOptions(raw: unknown): Options {
  const value = record(raw) ?? {};
  const models = record(value.models) ?? {};
  return {
    ...(Array.isArray(value.plugins) ? { plugins: strings(value.plugins) } : {}),
    hooks: value.hooks !== false,
    mcp: value.mcp !== false,
    models: Object.fromEntries(
      Object.entries(models).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    ),
  };
}

function frontmatter(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {} as Record<string, string>, body: text };
  const data: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field)
      data[field[1]] = field[2].trim().replace(/^(["'])(.*)\1$/, (_match, _quote: string, inner: string) => inner);
  }
  return { data, body: text.slice(match[0].length) };
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return markdownFiles(full);
      return entry.isFile() && entry.name.endsWith('.md') ? [full] : [];
    })
    .sort();
}

function readJson(file: string) {
  try {
    return record(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

function parseJson(text: string) {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isDirectory(dir: string) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// --- The slice of OpenCode's plugin API this file uses (`@opencode/plugin`, kept local) -------------

interface Options {
  plugins?: string[];
  hooks: boolean;
  mcp: boolean;
  models: Record<string, string>;
}

interface Hook {
  event: string;
  matcher: string | undefined;
  command: string;
  timeoutMs: number;
  root: string;
}

type McpServer =
  | { type: 'remote'; url: string; headers?: Record<string, string> }
  | { type: 'local'; command: string[]; environment?: Record<string, string> };

interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

interface LoadedPlugin {
  name: string;
  root: string;
  skills: { id: string; name: string; description?: string; autoinvoke?: boolean; path: string; content: string }[];
  commands: { name: string; description?: string; template: string }[];
  agents: {
    id: string;
    description?: string;
    system: string;
    model?: { providerID: string; id: string };
    steps?: number;
    permissions: Rule[];
  }[];
  mcp: Record<string, McpServer>;
  hooks: Hook[];
  unbridged: string[];
  problems: string[];
}

interface Registration {
  dispose: () => Promise<void>;
}

interface Prompt {
  text?: string;
  [key: string]: unknown;
}

interface AgentInfo {
  name: string;
  mode: string;
  hidden: boolean;
  system?: string;
  description?: string;
  model?: { providerID: string; id: string };
  steps?: number;
  permissions: Rule[];
}

interface Context {
  options?: unknown;
  location: { directory: string };
  skill: {
    transform(
      edit: (editor: { get(id: string): unknown; add(skill: LoadedPlugin['skills'][number]): void }) => void,
    ): Promise<Registration>;
    reload(): Promise<void>;
  };
  command: {
    transform(
      edit: (editor: {
        add(command: {
          name: string;
          description?: string;
          execute(input: { sessionID: string; prompt: Prompt; delivery: unknown }): Promise<void>;
        }): void;
      }) => void,
    ): Promise<Registration>;
    reload(): Promise<void>;
  };
  agent: {
    transform(
      edit: (editor: { update(id: string, update: (agent: AgentInfo) => void): void }) => void,
    ): Promise<Registration>;
    reload(): Promise<void>;
  };
  mcp: {
    transform(
      edit: (editor: { get(name: string): unknown; set(name: string, server: McpServer): void }) => void,
    ): Promise<Registration>;
    reload(): Promise<void>;
  };
  tool: {
    hook(
      name: 'execute.before',
      callback: (event: { tool: string; sessionID: string; input: unknown }) => Promise<void>,
    ): Promise<Registration>;
  };
  event: { subscribe(input: { types: string[]; signal: AbortSignal }): AsyncIterable<{ data?: unknown }> };
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    prompt(input: Record<string, unknown>): Promise<unknown>;
    instructions: { entry: { put(input: { sessionID: string; key: string; value: unknown }): Promise<unknown> } };
  };
}
