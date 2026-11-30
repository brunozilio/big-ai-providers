import type { InstallListed, InstallStep, ProviderMachine } from "sdk/machine.ts";
import type { ConfigSchema } from "sdk/providers/index.ts";
import { type Config, type Model, type TierPick, capabilities, invalid, option, parsed, pick, text, unauthorized, words } from "sdk/providers/index.ts";

import { type Wanted, authorization, signedIn, wanted, whoami } from "../hub/huggingface.ts";
import { localsOf, removed, repoOf } from "../hub/locals.ts";
import { sha256 } from "../hub/sha256.ts";
import { CHAT } from "../wires/chat.ts";
import { type EncodeInput, classifyWith, encodeWith, fail, frameWith } from "../wires/common.ts";

export { refresh, tokens } from "../hub/huggingface.ts";

type Listed = InstallListed;
type Machine = ProviderMachine & { config: Config & Record<string, any> };
type File = { name: string; size: number | null; sha256: string | null };
type Found = { repo: string; folder: string; files: File[] };

const RUNTIME = "mlx-vlm";
const PROGRAM = "bin/mlx_vlm.server";
const MARK = "config.json";
const KEPT = /\.(safetensors|json|jinja|txt|model|tiktoken)$/i;
const WEIGHTS = /\.safetensors$/i;

export const config: ConfigSchema = {
  hub: { default: "https://huggingface.co", description: "The model hub" },
  client_id: { default: "26be6b09-91c5-47da-9861-d2d2bb7a7e36", description: "The OAuth client id" },
  runtime: { default: "mlx-vlm==0.8.1", description: "The Python package that serves the models" },
  runtime_before: { default: "2026-11-29", description: "Its dependencies are the ones published up to this date" },
  python: { default: "3.12", description: "The Python version the runtime uses" },
  context: { default: "65536", description: "The context window in tokens" },
  temperature: { default: "0.6", description: "The sampling temperature" },
  top_p: { default: "0.95", description: "The nucleus sampling threshold" },
  prefix_cache: { default: "on", choices: ["on", "off"], description: "Keep what the model already read in memory, so the next message reads only what is new" },
  prefix_cache_entries: { default: "4", description: "How many conversations the prefix cache keeps at once" },
  prefix_cache_disk: { default: "on", choices: ["on", "off"], description: "Also keep it on disk, in a folder only this user reads, so it outlives the model's time in memory" },
  prefix_cache_disk_gb: { default: "10", description: "The most that each model may keep on disk, in GB" },
  cools: { default: "on", choices: ["on", "off"], description: "Let an unused model leave the memory early when this computer runs short of it" },
  server_args: { default: "", description: "More mlx_vlm.server arguments, separated by spaces" },
  idle_minutes: { default: "15", description: "Minutes a model stays loaded with no turn" },
  ready_seconds: { default: "600", description: "Seconds the server may take to start" },
};

export function provider() {
  return {
    id: "mlx-local",
    name: "MLX",
    label: "MLX",
    wayName: { en: "Local", es: "Local", pt: "Local" },
    logo: "logo.svg",
    access: "code",
    rank: 96,
    slot: "0x7072_6f76_6964_6572_0000_0000_0000_000c",
    window: 65_536,
    framing: "sse",
    servesAll: true,
    catalogTiers: true,
    region: "local",
    dataHandling: { training: "no", retention: "none" },
  };
}

export function fields({ language }: { language: string }) {
  return [
    {
      name: "model",
      label: pick(language, "Hugging Face model", "Modelo de Hugging Face", "Modelo do Hugging Face"),
      kind: "text",
      mono: true,
      placeholder: "mlx-community/Qwen3-8B-4bit",
      help: pick(
        language,
        "owner/repo of an MLX model; with more than one model in it, owner/repo:NAME (e.g. :16GB).",
        "dueño/repo de un modelo MLX; si tiene más de un modelo, dueño/repo:NOMBRE (p. ej. :16GB).",
        "dono/repo de um modelo MLX; se tiver mais de um modelo, dono/repo:NOME (ex.: :16GB).",
      ),
    },
  ];
}

export const base = () => "";

export const headers = (): [string, string][] => [["accept", "text/event-stream"]];

const listed = (ctx: ProviderMachine): Listed[] => (ctx.install.list() ?? []).filter((item: Listed) => item.name !== RUNTIME && item.state !== "absent");

export const catalog = (_: unknown, ctx: ProviderMachine) => ({ answered: { data: listed(ctx) } });

export const locals = (_: unknown, ctx: ProviderMachine) => localsOf(ctx, listed(ctx));

export const removeLocal = ({ key }: { key: unknown }, ctx: ProviderMachine) => removed(ctx, listed(ctx), key);

export function labelOf(item: Listed): string {
  const name = item.name.split("--").slice(1).join(" ") || item.name;
  if (item.state === "installed") return name;
  if (item.state === "failed" || (item.state === "paused" && item.reason)) return `${name} (${item.reason ?? "failed"})`;
  const percent = item.total ? Math.floor((100 * item.received) / item.total) : 0;
  return `${name} (${percent}%)`;
}

const bytesOf = (item: Listed) => item.files.filter((file) => WEIGHTS.test(file.path)).reduce((sum, file) => sum + Number(file.bytes), 0);

export function page({ value }, ctx) {
  const items: Listed[] = Array.isArray(value?.data) ? value.data : [];
  const models: Model[] = items
    .slice()
    .sort((a, b) => Number(b.state === "installed") - Number(a.state === "installed"))
    .map((item) => {
      const model = option(ctx, item.name, labelOf(item));
      model.window = Number.parseInt(ctx.config.context, 10) || null;
      model.capabilities = capabilities({ reasoning: true, bytes: bytesOf(item) || null, complete: item.state === "installed" });
      return model;
    });
  return { models, next: null };
}

export function tierModel({ weight, models }: TierPick): string | null {
  const sized = models
    .filter((model) => model.capabilities?.complete === true)
    .map((model) => ({ id: model.id, bytes: Number(model.capabilities?.bytes) }))
    .filter((model) => Number.isFinite(model.bytes) && model.bytes > 0)
    .sort((a, b) => a.bytes - b.bytes);
  return (weight === "light" ? sized[0] : sized[sized.length - 1])?.id ?? null;
}

const number = (value: unknown): number | undefined => {
  const given = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(given) ? given : undefined;
};

function effortOf(effort: string): Record<string, unknown> {
  if (effort === "") return {};
  if (effort === "none" || effort === "off" || effort === "minimal") return { enable_thinking: false };
  return { enable_thinking: true, reasoning_effort: effort === "low" || effort === "medium" ? effort : "high" };
}

function shape(ctx: Machine, path: string, body, effort: string) {
  for (const key of ["temperature", "top_p"]) {
    const given = number(ctx.config[key]);
    if (body[key] === undefined && given !== undefined) body[key] = given;
  }
  return Object.assign(body, effortOf(String(effort ?? "")), { model: path });
}

const bareName = (model: string) => model.slice(model.lastIndexOf(":") + 1);

function modelPath(ctx: Machine, items: Listed[], name: string): string {
  const item = items.find((each) => each.name === name);
  if (item === undefined) return fail("provider", `${name} is not downloaded: sign in to MLX again with this model`);
  if (item.state === "installing") return fail("overloaded", `${labelOf(item)} is still downloading`);
  if (item.state !== "installed") return fail("provider", labelOf(item));
  return `${ctx.install.folder()}/${name}`;
}

function runtimePath(ctx: Machine, items: Listed[]): string {
  const item = items.find((each) => each.name === RUNTIME);
  if (item?.state === "installing") return fail("overloaded", `${RUNTIME} is still being installed`);
  if (item?.state === "failed") return fail("provider", `${RUNTIME}: ${item.reason ?? "failed"}`);
  if (item?.state !== "installed") return fail("provider", `${RUNTIME} is not installed: sign in to MLX again`);
  return `${ctx.install.folder()}/${RUNTIME}/${PROGRAM}`;
}

export function serverArgs(settings): string[] {
  return ["--host", "127.0.0.1", "--port", "{port}", ...words(settings.server_args ?? "")];
}

const off = (value: unknown) => text(value)?.trim() === "off";

export function serverEnv(settings, kept: string | null = null): Record<string, string> {
  const offline = { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" };
  if (off(settings.prefix_cache)) return offline;
  const entries = Number.parseInt(settings.prefix_cache_entries, 10);
  const memory = { ...offline, APC_ENABLED: "1", APC_DISK_ENABLED: "0", APC_CHECKPOINT_ENTRIES: String(entries > 0 ? entries : 4) };
  if (kept === null) return memory;
  const most = Number.parseFloat(settings.prefix_cache_disk_gb);
  return { ...memory, APC_DISK_ENABLED: "1", APC_DISK_PATH: kept, APC_DISK_MAX_GB: String(most > 0 ? most : 10) };
}

function privateOf(ctx: Machine, name: string): string | null {
  try {
    return text(ctx.install.private({ name })) ?? null;
  } catch {
    return null;
  }
}

export function served(ctx: Machine, model: string): { base: string; path: string } {
  const name = bareName(model);
  const items = ctx.install.list() ?? [];
  const path = modelPath(ctx, items, name);
  const command = runtimePath(ctx, items);
  const own = privateOf(ctx, name);
  const kept = off(ctx.config.prefix_cache_disk) ? null : own;
  const idle = Number.parseInt(ctx.config.idle_minutes, 10);
  const started = ctx.process.start({
    key: name,
    command,
    args: serverArgs(ctx.config),
    env: serverEnv(ctx.config, kept),
    ...(own !== null && !off(ctx.config.cools) ? { coolsUnderPressure: true } : {}),
    port: true,
    ready: { http: "/health", seconds: Number.parseInt(ctx.config.ready_seconds, 10) || 600 },
    ...(Number.isFinite(idle) && idle > 0 ? { idleSeconds: idle * 60 } : {}),
  });
  if (typeof started?.port !== "number") return fail("overloaded", `${name} is still loading`);
  return { base: `http://127.0.0.1:${started.port}/v1`, path };
}

export const encode = (input: EncodeInput, ctx: Machine) => {
  const own = served(ctx, input.turn.model);
  const hooks = {
    codec: () => CHAT,
    path: () => "/chat/completions",
    headers: () => headers(),
    shape: (_model: unknown, body, effort: string) => shape(ctx, own.path, body, effort),
  };
  return encodeWith(hooks, { ...input, base: own.base });
};

export function warm({ model }: { model: string }, ctx): void {
  const own = served(ctx, model);
  const body = JSON.stringify({ model: own.path, messages: [{ role: "user", content: "." }], max_tokens: 1, enable_thinking: false });
  const reached = ctx.http.post({ url: `${own.base}/chat/completions`, headers: [["content-type", "application/json"]], body });
  if (reached.status !== 200) invalid(`the model server answered HTTP ${reached.status}`);
}

export const frame = (input) => frameWith(CHAT, input);

export const classify = (input) => classifyWith(CHAT, input);

export function check({ config: given }: { config: Config }) {
  if (!given.auth?.access_token) unauthorized("sign in to Hugging Face again");
}

const folderOf = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));

const resolved = (ctx, repo: string, name: string) => `${ctx.config.hub}/${repo}/resolve/main/${name.split("/").map(encodeURIComponent).join("/")}`;

function filesOf(ctx, token: string, repo: string): File[] {
  const reached = ctx.http.get({ url: `${ctx.config.hub}/api/models/${repo}?blobs=true`, headers: authorization(token) });
  if (reached.status === 401 || reached.status === 403) unauthorized(`${repo} is gated or private: accept its terms on Hugging Face first`);
  if (reached.status === 404) invalid(`there is no model ${repo} on Hugging Face`);
  if (reached.status !== 200) invalid(`Hugging Face answered HTTP ${reached.status} for ${repo}`);
  const siblings = parsed(reached.body)?.siblings;
  return (Array.isArray(siblings) ? siblings : [])
    .filter((item) => typeof item?.rfilename === "string")
    .map((item) => ({
      name: item.rfilename,
      size: typeof item.lfs?.size === "number" ? item.lfs.size : typeof item.size === "number" ? item.size : null,
      sha256: text(item.lfs?.sha256) ?? null,
    }));
}

export function chosen(files: File[], want: Wanted): Found {
  const holds = (folder: string, matches: (name: string) => boolean) => files.some((file) => folderOf(file.name) === folder && matches(file.name));
  const folders = [...new Set(files.map((file) => folderOf(file.name)))]
    .filter((folder) => holds(folder, (name) => WEIGHTS.test(name)) && files.some((file) => file.name === (folder ? `${folder}/${MARK}` : MARK)))
    .sort();
  if (folders.length === 0) invalid(`${want.repo} has no MLX model (a ${MARK} next to its .safetensors)`);
  const asked = want.quant?.toLowerCase();
  const matching = asked ? folders.filter((folder) => folder.toLowerCase().endsWith(asked)) : folders;
  if (matching.length !== 1) invalid(`${want.repo} has ${folders.join(", ")}: write ${want.repo}:NAME, with the end of one of these names`);
  const folder = matching[0];
  const inside = (name: string) => (folder === "" ? !name.includes("/") : name.startsWith(`${folder}/`));
  return { repo: want.repo, folder, files: files.filter((file) => inside(file.name) && KEPT.test(file.name)) };
}

const plainPart = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_");

export const installName = (found: Found) => [...found.repo.split("/"), ...(found.folder ? [found.folder] : [])].map(plainPart).join("--");

function checksum(ctx, token: string, found: Found, file: File): string {
  if (file.sha256) return file.sha256;
  const reached = ctx.http.get({ url: resolved(ctx, found.repo, file.name), headers: authorization(token) });
  if (reached.status === 401 || reached.status === 403) unauthorized(`${found.repo} is gated: accept its terms on Hugging Face first`);
  if (reached.status !== 200) invalid(`Hugging Face answered HTTP ${reached.status} for ${file.name}`);
  return sha256(reached.body);
}

export function modelSteps(ctx, token: string, found: Found): InstallStep[] {
  return found.files.map((file) => ({
    download: {
      url: resolved(ctx, found.repo, file.name),
      sha256: checksum(ctx, token, found, file),
      archive: "none",
      to: found.folder ? file.name.slice(found.folder.length + 1) : file.name,
      headers: authorization(token),
      bytes: file.size ?? undefined,
    },
  }));
}

export function runtimeSteps(settings): InstallStep[] {
  const before = text(settings.runtime_before)?.trim();
  return [
    { run: { command: "uv", args: ["venv", "--relocatable", "--allow-existing", "--python", settings.python, "{dir}"] } },
    { run: { command: "uv", args: ["pip", "install", "--python", "{dir}/bin/python", ...(before ? ["--exclude-newer", before] : []), settings.runtime] } },
  ];
}

function runtime(ctx) {
  const known = (ctx.install.list() ?? []).find((item: Listed) => item.name === RUNTIME && item.state === "installed");
  if (known) return;
  if (!ctx.process.which({ command: "uv" })) invalid("MLX needs uv to install its Python runtime: https://docs.astral.sh/uv");
  ctx.install.run({ name: RUNTIME, program: PROGRAM, steps: runtimeSteps(ctx.config), waitMs: 0 });
}

function fetched(ctx, token: string, found: Found): void {
  const steps = modelSteps(ctx, token, found);
  runtime(ctx);
  const name = installName(found);
  ctx.install.run({ name, program: MARK, steps, waitMs: 0 });
  ctx.log(`downloading ${found.files.length} files from ${found.repo}${found.folder ? `/${found.folder}` : ""} as ${name}`);
}

export function resumeLocal({ key, config: given }: { key: unknown; config: Config }, ctx): void {
  const token = given.auth?.access_token || unauthorized("sign in to Hugging Face again");
  const want = repoOf(text(key) ?? "");
  const found = chosen(filesOf(ctx, token, want.repo), want);
  if (installName(found) !== key) invalid(`${want.repo} no longer has ${String(key)}`);
  fetched(ctx, token, found);
}

export function signIn({ fields: given }, ctx) {
  if (ctx.platform?.os !== "macos" || ctx.platform?.arch !== "aarch64") invalid("MLX runs only on a Mac with Apple silicon");
  const want = wanted(given?.model);
  const auth = signedIn(ctx);
  const who = whoami(ctx, auth.access_token);
  fetched(ctx, auth.access_token, chosen(filesOf(ctx, auth.access_token, want.repo), want));
  return { auth: { ...auth, account_id: who, email: who } };
}
