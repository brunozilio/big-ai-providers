import type { InstallListed, InstallStep, ProviderMachine } from "sdk/machine.ts";
import type { ConfigSchema } from "sdk/providers/index.ts";
import {
  type Config,
  type Model,
  type Reached,
  type TierPick,
  type Tokens,
  capabilities,
  formRequest,
  invalid,
  option,
  parsed,
  pick,
  standard,
  text,
  tryPost,
  unauthorized,
  words,
} from "sdk/providers/index.ts";

import { type EncodeInput, classifyWith, encodeWith, fail, frameWith } from "../wires/common.ts";
import { CHAT } from "../wires/chat.ts";
import { withTextCalls } from "./calls.ts";

type File = { name: string; size: number | null; sha256: string | null };
type Listed = InstallListed;
type Machine = ProviderMachine & { config: Config & Record<string, any> };
type Wanted = { repo: string; quant: string | null };
type Found = { repo: string; files: File[] };

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_INTERVAL = 60;
const FORM: [string, string][] = [
  ["content-type", "application/x-www-form-urlencoded"],
  ["accept", "application/json"],
];
const PART = /-(\d{5})-of-(\d{5})\.gguf$/i;
const QUANT = /[.\-_]((?:I?Q\d[A-Z0-9_]*)|BF16|F16|F32)(?:-\d{5}-of-\d{5})?\.gguf$/i;
const CANDIDATES = 30;
const TRIED = 6;

const SERVER = "llama-server";
const JUST_USED = 3000;
const LOCAL = withTextCalls(CHAT);

export const config: ConfigSchema = {
  hub: { default: "https://huggingface.co", description: "The model hub" },
  client_id: { default: "26be6b09-91c5-47da-9861-d2d2bb7a7e36", description: "The OAuth client id" },
  quants: { default: "Q4_K_M Q5_K_M Q4_K_S Q6_K Q8_0 IQ4_XS Q4_0", description: "The preferred quantizations, in order, separated by spaces" },
  context: { default: "65536", description: "The context window in tokens" },
  temperature: { default: "0.6", description: "The sampling temperature" },
  top_p: { default: "0.95", description: "The nucleus sampling threshold" },
  top_k: { default: "20", description: "How many tokens sampling keeps" },
  min_p: { default: "0", description: "The minimum token probability kept" },
  gpu_layers: { description: "How many layers run on the GPU" },
  server: { default: "", description: "The llama-server to run; empty installs the official build or uses the one on PATH" },
  releases: { default: "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20", description: "Where the official llama.cpp builds are listed" },
  build: { default: "", description: "The build to install (e.g. macos-arm64, ubuntu-vulkan-x64, win-cuda-12.4-x64); empty picks the CPU or Metal build for this machine" },
  server_args: { default: "", description: "More llama-server arguments, separated by spaces" },
  idle_minutes: { default: "15", description: "Minutes a model stays loaded with no turn" },
  when_busy: {
    default: "wait",
    choices: ["wait", "together"],
    description: "What a turn does while another model is answering: wait until it ends, or run both together (needs memory for both)",
  },
  busy_seconds: { default: "600", description: "Seconds a turn waits for another model to end its answer" },
  ready_seconds: { default: "600", description: "Seconds a model may take to load" },
};

export function provider() {
  return {
    id: "llamacpp-local",
    name: "llama.cpp",
    label: "llama.cpp",
    wayName: { en: "Local", es: "Local", pt: "Local" },
    logo: "logo.svg",
    access: "code",
    rank: 95,
    slot: "0x7072_6f76_6964_6572_0000_0000_0000_000b",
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
      placeholder: "huihui-ai/Huihui-Qwen3.8-27B-abliterated",
      help: pick(
        language,
        "owner/repo, optionally with :QUANT (e.g. :Q8_0). A repo without GGUF files is served from its most downloaded GGUF quantization.",
        "dueño/repo, opcionalmente con :QUANT (p. ej. :Q8_0). Un repo sin archivos GGUF usa su cuantización GGUF más descargada.",
        "dono/repo, opcionalmente com :QUANT (ex.: :Q8_0). Um repo sem arquivos GGUF usa a quantização GGUF mais baixada dele.",
      ),
    },
  ];
}

export const base = () => "";

export const headers = (): [string, string][] => [["accept", "text/event-stream"]];

const listed = (ctx: ProviderMachine): Listed[] => (ctx.install.list() ?? []).filter((item: Listed) => item.name !== SERVER && item.state !== "absent");

export const catalog = (_: unknown, ctx) => ({ answered: { data: listed(ctx) } });

const gguf = (path: string) => /\.gguf$/i.test(path) && !/mmproj/i.test(path);

export function modelFile(item: Listed): string | null {
  const parts = item.files.map((file) => file.path).filter(gguf);
  return parts.find((path) => !PART.test(path)) ?? parts.find((path) => Number(path.match(PART)?.[1]) === 1) ?? null;
}

export function labelOf(item: Listed): string {
  const name = item.name.split("--").slice(1).join(" ") || item.name;
  if (item.state === "installed") return name;
  if (item.state === "failed") return `${name} (${item.reason ?? "failed"})`;
  const percent = item.total ? Math.floor((100 * item.received) / item.total) : 0;
  return `${name} (${percent}%)`;
}

function bytesOf(item: Listed): number | null {
  const sizes = item.files.filter((file) => gguf(file.path)).map((file) => Number(file.bytes));
  const known = sizes.filter((size) => Number.isFinite(size) && size > 0);
  return known.length > 0 ? known.reduce((sum, size) => sum + size, 0) : null;
}

export function page({ value }, ctx) {
  const items: Listed[] = Array.isArray(value?.data) ? value.data : [];
  const ready = (item: Listed) => item.state === "installed" && modelFile(item) !== null;
  const models: Model[] = items
    .filter((item) => ready(item) || item.state !== "installed")
    .sort((a, b) => Number(ready(b)) - Number(ready(a)))
    .map((item) => {
      const model = option(ctx, item.name, labelOf(item));
      model.window = Number.parseInt(ctx.config.context, 10) || null;
      model.capabilities = capabilities({ reasoning: true, bytes: bytesOf(item), complete: ready(item) });
      return model;
    });
  return { models, next: null };
}

export function tierModel({ weight, models }: TierPick): string | null {
  const sized = models
    .filter((model) => model.capabilities?.complete === true)
    .map((model) => ({ id: model.id, bytes: Number(model.capabilities?.bytes) }))
    .filter((model) => Number.isFinite(model.bytes) && model.bytes > 0);
  if (sized.length === 0) return null;
  const light = weight === "light";
  const best = sized.reduce((kept, model) => ((light ? model.bytes < kept.bytes : model.bytes > kept.bytes) ? model : kept));
  return best.id;
}

function effortOf(effort: string): Record<string, unknown> {
  if (effort === "none" || effort === "off" || effort === "minimal") return { enable_thinking: false };
  if (effort === "low" || effort === "medium") return { enable_thinking: true, reasoning_effort: effort };
  if (effort === "") return {};
  return { enable_thinking: true, reasoning_effort: "xhigh" };
}

function number(value: unknown): number | undefined {
  const parsed = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function shape(ctx, body, effort: string) {
  const config = ctx.config;
  const sampling = { temperature: config.temperature, top_p: config.top_p, top_k: config.top_k, min_p: config.min_p };
  for (const [key, value] of Object.entries(sampling)) {
    if (body[key] === undefined && number(value) !== undefined) body[key] = number(value);
  }
  body.chat_template_kwargs = effortOf(String(effort ?? ""));
  return body;
}

const bareName = (model: string) => model.slice(model.lastIndexOf(":") + 1);

function serverProgram(ctx: Machine, items: Listed[]): string {
  const chosen = text(ctx.config.server)?.trim();
  if (chosen) return chosen;
  const installed = items.find((item) => item.name === SERVER && item.state === "installed");
  const path = installed?.files.map((file) => file.path).find((file) => /(^|\/)llama-server(\.exe)?$/.test(file));
  if (path) return `${ctx.install.folder()}/${SERVER}/${path}`;
  return ctx.process.which({ command: SERVER }) ?? fail("provider", "llama-server is not installed: sign in to llama.cpp again or put llama-server on PATH");
}

function modelPath(ctx: Machine, items: Listed[], name: string): string {
  const item = items.find((each) => each.name === name);
  if (item === undefined) return fail("provider", `${name} is not downloaded: sign in to llama.cpp again with this model`);
  if (item.state === "installing") return fail("overloaded", `${labelOf(item)} is still downloading`);
  if (item.state === "failed") return fail("provider", labelOf(item));
  const file = modelFile(item) ?? fail("provider", `${name} has no GGUF file`);
  return `${ctx.install.folder()}/${name}/${file}`;
}

export function serverArgs(config, path: string): string[] {
  const layers = number(config.gpu_layers);
  const context = Number.parseInt(config.context, 10) || 0;
  return [
    "--model", path,
    "--host", "127.0.0.1",
    "--port", "{port}",
    "--jinja",
    ...(context > 0 ? ["--ctx-size", String(context)] : []),
    ...(layers === undefined ? [] : ["--n-gpu-layers", String(layers)]),
    ...words(config.server_args ?? ""),
  ];
}

function running(ctx: ProviderMachine) {
  try {
    return ctx.process.list() ?? [];
  } catch {
    return [];
  }
}

const seconds = (value: unknown, otherwise: number) => {
  const given = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(given) && given >= 0 ? given : otherwise;
};

function freeOthers(ctx: Machine, name: string) {
  const together = ctx.config.when_busy === "together";
  const deadline = together ? 0 : 1000 * seconds(ctx.config.busy_seconds, 600);
  for (const other of running(ctx)) {
    if (other.key === name) continue;
    const stopped = ctx.process.stop({ key: other.key, unusedMs: JUST_USED, waitMs: deadline });
    if (!stopped && !together) fail("overloaded", `${other.key} is still answering; set when_busy = "together" in [llm.llamacpp] to run both`);
  }
}

export function served(ctx: Machine, model: string): string {
  const name = bareName(model);
  const items = ctx.install.list() ?? [];
  const path = modelPath(ctx, items, name);
  const command = serverProgram(ctx, items);
  freeOthers(ctx, name);
  const idle = Number.parseInt(ctx.config.idle_minutes, 10);
  const started = ctx.process.start({
    key: name,
    command,
    args: serverArgs(ctx.config, path),
    port: true,
    ready: { http: "/health", seconds: Number.parseInt(ctx.config.ready_seconds, 10) || 600 },
    ...(Number.isFinite(idle) && idle > 0 ? { idleSeconds: idle * 60 } : {}),
  });
  if (typeof started?.port !== "number") return fail("overloaded", `${name} is still loading`);
  return `http://127.0.0.1:${started.port}/v1`;
}

const hooks = (ctx) => ({
  codec: () => LOCAL,
  path: () => "/chat/completions",
  headers: () => headers(),
  shape: (_model: unknown, body, effort: string) => shape(ctx, body, effort),
});

export const encode = (input: EncodeInput, ctx) => {
  const own = input.base === "" ? served(ctx, input.turn.model) : input.base;
  return encodeWith(hooks(ctx), { ...input, base: own });
};

export const frame = (input) => frameWith(LOCAL, input);

export const classify = (input) => classifyWith(LOCAL, input);

export function wanted(raw: unknown): Wanted {
  const typed = text(raw)?.trim() ?? invalid("say which Hugging Face model to run, as owner/repo");
  const bare = typed.replace(/^https?:\/\/(www\.)?huggingface\.co\//i, "").replace(/\/(tree|blob|resolve)\/.*$/, "").replace(/\/+$/, "");
  const [repo, quant] = bare.split(":");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) invalid(`${typed} is not a Hugging Face model; write it as owner/repo`);
  return { repo, quant: text(quant)?.trim() ?? null };
}

const authorization = (token: string): [string, string][] => (token ? [["authorization", `Bearer ${token}`]] : []);

function whoami(ctx, token: string): string {
  const reached = ctx.http.get({ url: `${ctx.config.hub}/api/whoami-v2`, headers: authorization(token) });
  if (reached.status === 401) unauthorized("Hugging Face refused the sign-in");
  if (reached.status !== 200) invalid(`Hugging Face answered HTTP ${reached.status} when checking the sign-in`);
  return text(parsed(reached.body)?.name) ?? invalid("Hugging Face did not say who signed in");
}

export function check({ config }: { config: Config }) {
  if (!config.auth?.access_token) unauthorized("sign in to Hugging Face again");
}

export function refresh({ previous }: { previous: Tokens }, ctx) {
  if (!previous.refresh_token) return null;
  const pairs: [string, string][] = [
    ["grant_type", "refresh_token"],
    ["refresh_token", previous.refresh_token ?? ""],
    ["client_id", ctx.config.client_id],
  ];
  return formRequest(ctx, `${ctx.config.hub}/oauth/token`, pairs);
}

export const tokens = (input, ctx) => standard(ctx, input);

function device(ctx, reached: Reached) {
  const failed = () => unauthorized(`Hugging Face refused the device sign-in (HTTP ${reached.status})`);
  if (reached.status !== 200) failed();
  const value = parsed(reached.body) ?? failed();
  const open = text(value.verification_uri_complete) ?? text(value.verification_uri) ?? failed();
  if (!open.startsWith("https://")) failed();
  return {
    device_code: text(value.device_code) ?? failed(),
    user_code: text(value.user_code) ?? failed(),
    open,
    interval: Math.max(1, Number.isInteger(value.interval) ? value.interval : 5),
    expires_in: Math.max(60, Number.isInteger(value.expires_in) ? value.expires_in : 900),
  };
}

function polled(reached: Reached): "granted" | "pending" | "slow" {
  const value = parsed(reached.body) ?? {};
  if (reached.status === 200 && text(value.access_token)) return "granted";
  if (value.error === "authorization_pending" || (reached.status >= 500 && !value.error)) return "pending";
  if (value.error === "slow_down") return "slow";
  if (value.error === "access_denied") unauthorized("the Hugging Face sign-in was denied");
  if (value.error === "expired_token") unauthorized("the Hugging Face code expired before it was approved");
  if (typeof value.error === "string") unauthorized(text(value.error_description) ?? value.error);
  return "pending";
}

function approved(ctx, code): Reached {
  const body = ctx.oauth.form([
    ["grant_type", GRANT],
    ["device_code", code.device_code],
    ["client_id", ctx.config.client_id],
  ]);
  let pause = code.interval;
  let waited = 0;
  for (;;) {
    if (waited >= code.expires_in) unauthorized("the Hugging Face code expired before it was approved");
    ctx.clock.sleep(pause);
    waited += pause;
    const reached = tryPost(ctx, `${ctx.config.hub}/oauth/token`, FORM, body);
    if (reached === undefined) continue;
    const state = polled(reached);
    if (state === "granted") return reached;
    if (state === "slow") pause = Math.min(pause + 5, MAX_INTERVAL);
  }
}

function signedIn(ctx): Tokens {
  const body = ctx.oauth.form([["client_id", ctx.config.client_id]]);
  const code = device(ctx, ctx.http.post({ url: `${ctx.config.hub}/oauth/device`, headers: FORM, body }));
  ctx.browser.open({ url: code.open, code: code.user_code });
  const { status, body: granted } = approved(ctx, code);
  return tokens({ status, body: granted, previous: null, now: ctx.clock.now() }, ctx);
}

function filesOf(ctx, token: string, repo: string): File[] {
  const reached = ctx.http.get({ url: `${ctx.config.hub}/api/models/${repo}?blobs=true`, headers: authorization(token) });
  if (reached.status === 401 || reached.status === 403) {
    unauthorized(`${repo} is gated or private: accept its terms on Hugging Face and sign in with a token that can read it`);
  }
  if (reached.status === 404) invalid(`there is no model ${repo} on Hugging Face`);
  if (reached.status !== 200) invalid(`Hugging Face answered HTTP ${reached.status} for ${repo}`);
  const siblings = parsed(reached.body)?.siblings;
  const all = Array.isArray(siblings) ? siblings : [];
  return all
    .filter((item) => typeof item?.rfilename === "string" && /\.gguf$/i.test(item.rfilename) && !/mmproj/i.test(item.rfilename))
    .map((item) => ({
      name: item.rfilename,
      size: typeof item.lfs?.size === "number" ? item.lfs.size : typeof item.size === "number" ? item.size : null,
      sha256: text(item.lfs?.sha256) ?? null,
    }));
}

const quantOf = (name: string) => name.match(QUANT)?.[1]?.toUpperCase() ?? "";

export function chosen(files: File[], quant: string | null, preferred: string[]): File[] {
  const order = quant ? [quant.toUpperCase()] : preferred.map((name) => name.toUpperCase());
  const byName = (a: File, b: File) => (a.name < b.name ? -1 : 1);
  for (const want of order) {
    const matching = files.filter((file) => quantOf(file.name) === want);
    if (matching.length > 0) return matching.sort(byName);
  }
  if (quant || files.length === 0) return [];
  const first = quantOf(files[0].name);
  return files.filter((file) => quantOf(file.name) === first).sort(byName);
}

function derivatives(ctx, token: string, repo: string): string[] {
  const url = `${ctx.config.hub}/api/models?filter=base_model:quantized:${repo}&sort=downloads&direction=-1&limit=${CANDIDATES}`;
  const reached = ctx.http.get({ url, headers: authorization(token) });
  const listed = reached.status === 200 ? parsed(reached.body) : [];
  const ids: string[] = (Array.isArray(listed) ? listed : []).map((item) => item?.id).filter((id) => typeof id === "string");
  const name = repo.split("/")[1].toLowerCase();
  const close = ids.filter((id) => id.split("/")[1]?.toLowerCase().startsWith(name));
  return [...close, ...ids.filter((id) => !close.includes(id))].filter((id) => /gguf/i.test(id) || close.includes(id));
}

export function resolve(ctx, token: string, want: Wanted): Found {
  const preferred = words(ctx.config.quants);
  const own = chosen(filesOf(ctx, token, want.repo), want.quant, preferred);
  if (own.length > 0) return { repo: want.repo, files: own };
  for (const candidate of derivatives(ctx, token, want.repo).slice(0, TRIED)) {
    const files = chosen(filesOf(ctx, token, candidate), want.quant, preferred);
    if (files.length > 0) return { repo: candidate, files };
  }
  const which = want.quant ? ` with ${want.quant}` : "";
  return invalid(`neither ${want.repo} nor its quantizations on Hugging Face have GGUF files${which} that llama.cpp can run`);
}

const plainPart = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_");

export function installName(found: Found): string {
  const first = found.files[0]?.name ?? "";
  const quant = quantOf(first) || first.split("/").pop()?.replace(/\.gguf$/i, "") || "model";
  return [...found.repo.split("/"), quant].map(plainPart).join("--");
}

export function modelSteps(ctx, token: string, found: Found): InstallStep[] {
  return found.files.map((file) => {
    const path = file.name.split("/").map(encodeURIComponent).join("/");
    const sha256 = file.sha256 ?? invalid(`Hugging Face gave no checksum for ${file.name} in ${found.repo}`);
    return {
      download: {
        url: `${ctx.config.hub}/${found.repo}/resolve/main/${path}`,
        sha256,
        archive: "none",
        to: file.name.split("/").pop(),
        headers: authorization(token),
        bytes: file.size,
      },
    };
  });
}

function fetched(ctx, token: string, found: Found): string {
  const name = installName(found);
  const program = found.files[0].name.split("/").pop() ?? "";
  ctx.install.run({ name, program, steps: modelSteps(ctx, token, found), waitMs: 0 });
  return name;
}

export function buildOf(platform: { os: string; arch: string }): string {
  const arch = platform?.arch === "aarch64" ? "arm64" : "x64";
  if (platform?.os === "macos") return `macos-${arch}`;
  if (platform?.os === "windows") return `win-cpu-${arch}`;
  return `ubuntu-${arch}`;
}

export function serverRelease(ctx, releases: unknown) {
  const build = text(ctx.config.build)?.trim() || buildOf(ctx.platform);
  for (const release of Array.isArray(releases) ? releases : []) {
    const tag = text(release?.tag_name) ?? "";
    for (const archive of ["tar.gz", "zip"]) {
      const asset = (Array.isArray(release?.assets) ? release.assets : []).find((each) => each?.name === `llama-${tag}-bin-${build}.${archive}`);
      const sha256 = text(asset?.digest)?.replace(/^sha256:/, "");
      if (asset && sha256) return { tag, archive, url: text(asset.browser_download_url) ?? "", sha256, bytes: typeof asset.size === "number" ? asset.size : null };
    }
  }
  return invalid(`no official llama.cpp release has a ${build} build; set build or server in [llm.llamacpp]`);
}

export function serverSteps(release) {
  if (release.archive === "zip") {
    return { program: "llama-server.exe", steps: [{ download: { url: release.url, sha256: release.sha256, archive: "zip", bytes: release.bytes } }] };
  }
  const saved = "llama.tar.gz";
  return {
    program: `llama-${release.tag}/llama-server`,
    steps: [
      { download: { url: release.url, sha256: release.sha256, archive: "none", to: saved, bytes: release.bytes } },
      { run: { command: "tar", args: ["-xzf", saved] } },
    ],
  };
}

function server(ctx) {
  if (text(ctx.config.server)?.trim() || ctx.process.which({ command: SERVER })) return;
  const known = (ctx.install.list() ?? []).find((item: Listed) => item.name === SERVER && item.state === "installed");
  if (known) return;
  const reached = ctx.http.get({ url: ctx.config.releases, headers: [["accept", "application/vnd.github+json"], ["user-agent", "llama.cpp-provider"]] });
  if (reached.status !== 200) invalid(`the llama.cpp releases answered HTTP ${reached.status}`);
  const { program, steps } = serverSteps(serverRelease(ctx, parsed(reached.body)));
  ctx.install.run({ name: SERVER, program, steps, waitMs: 0 });
}

export function signIn({ fields }, ctx) {
  const want = wanted(fields?.model);
  const auth = signedIn(ctx);
  const who = whoami(ctx, auth.access_token);
  const found = resolve(ctx, auth.access_token, want);
  server(ctx);
  const name = fetched(ctx, auth.access_token, found);
  ctx.log(`downloading ${found.files.map((file) => file.name).join(", ")} from ${found.repo} as ${name}`);
  return { auth: { ...auth, account_id: who, email: who } };
}
