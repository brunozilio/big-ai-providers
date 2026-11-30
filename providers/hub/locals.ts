import type { InstallListed, ProcessListed, ProviderMachine } from "sdk/machine.ts";
import { invalid, text } from "sdk/providers/index.ts";

import type { Wanted } from "./huggingface.ts";

export type Local = {
  key: string;
  name: string;
  detail: string;
  state: string;
  reason: string | null;
  received: number;
  total: number | null;
  bytes: number | null;
  run: "answering" | "running" | "starting" | null;
};

const PARTS = 2;

export function repoOf(name: string): Wanted {
  const [owner, repo, ...rest] = name.split("--");
  if (!owner || !repo) invalid(`${name} does not say which Hugging Face model it is`);
  return { repo: `${owner}/${repo}`, quant: rest.join("--") || null };
}

function runOf(process: ProcessListed | undefined): Local["run"] {
  if (process?.state === "starting") return "starting";
  if (process?.state !== "running") return null;
  return process.busy ? "answering" : "running";
}

export function localsOf(ctx: ProviderMachine, models: InstallListed[]): Local[] {
  const processes = ctx.process.list() ?? [];
  return models.map((item) => localOf(item, processes.find((process) => process.key === item.name)));
}

export function localOf(item: InstallListed, process?: ProcessListed): Local {
  const parts = item.name.split("--");
  const name = parts.length > PARTS ? parts.slice(PARTS).join(" ") : (parts[1] ?? item.name);
  const bytes = item.files.reduce((sum, file) => sum + Number(file.bytes || 0), 0);
  return {
    key: item.name,
    name,
    detail: parts.slice(0, PARTS).join("/"),
    state: item.state,
    reason: text(item.reason) ?? null,
    received: item.received,
    total: item.total,
    bytes: item.state === "installed" && bytes > 0 ? bytes : item.total,
    run: item.state === "installed" ? runOf(process) : null,
  };
}

export function removed(ctx: ProviderMachine, models: InstallListed[], key: unknown): void {
  const name = text(key) ?? "";
  if (!models.some((item) => item.name === name)) invalid(`there is no model ${name} here`);
  ctx.process.stop({ key: name });
  ctx.install.remove({ name });
}
