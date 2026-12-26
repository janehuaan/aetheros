import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./paths.js";

/**
 * Manages the embedded Tailscale node (tsnet-helper) that exposes the LAN server over the
 * user's own tailnet. The helper is a long-lived background process with its own control API
 * on 127.0.0.1:8767; it survives daemon restarts so the tailnet node stays online.
 */

export type TailscaleStatus = {
	running: boolean;
	hostname?: string;
	ip?: string;
	url?: string;
	authUrl?: string;
	error?: string;
};

const CONTROL = "http://127.0.0.1:8767";
const HELPER_CANDIDATES = [
	process.env.AETHER_TSNET_HELPER,
	join(dataDir, "tools", "tsnet-helper", "tsnet-helper"),
	join(dataDir, "..", "tools", "tsnet-helper", "tsnet-helper"),
	join(process.env.HOME ?? "", "tools", "tsnet-helper", "tsnet-helper"),
];

function helperPath(): string | null {
	for (const candidate of HELPER_CANDIDATES) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	return null;
}

export function tailscaleAvailable(): boolean {
	return Boolean(process.env.AETHER_TSNET_HELPER) || helperPath() !== null;
}

async function controlRequest(path: string, options: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {}): Promise<TailscaleStatus> {
	const response = await fetch(`${CONTROL}${path}`, {
		method: options.method ?? "GET",
		headers: { "content-type": "application/json" },
		body: options.body ? JSON.stringify(options.body) : undefined,
		signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
	});
	if (!response.ok) throw new Error(`tsnet-helper HTTP ${response.status}`);
	return await response.json() as TailscaleStatus;
}

async function controlReachable(): Promise<boolean> {
	try {
		await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(2_000) });
		return true;
	} catch {
		return false;
	}
}

function spawnHelper(hostname: string, port: number): void {
	const path = helperPath();
	if (!path) return;
	const stateDir = join(dataDir, "tsnet");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	// Detached: the helper is a long-lived service and must survive daemon restarts.
	const proc = spawn(path, [], {
		detached: true,
		stdio: ["ignore", "ignore", "ignore"],
		env: { ...process.env, AETHER_TSNET_DIR: stateDir, AETHER_TSNET_DEBUG: process.env.AETHER_TSNET_DEBUG ?? "" },
	});
	proc.unref();
}

export async function tailscaleStatus(): Promise<TailscaleStatus> {
	if (!await controlReachable()) return { running: false };
	return await controlRequest("/status", { timeoutMs: 10_000 }).catch((error) => ({
		running: false,
		error: error instanceof Error ? error.message : String(error),
	}));
}

export async function tailscaleStart(hostname = "aetheros", port = 8765): Promise<TailscaleStatus> {
	if (!tailscaleAvailable()) throw new Error("tsnet-helper 未安装");
	if (!await controlReachable()) {
		spawnHelper(hostname, port);
		// Wait for the control API to come up (a fresh helper binds immediately).
		for (let i = 0; i < 20 && !await controlReachable(); i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		if (!await controlReachable()) throw new Error("tsnet-helper 启动失败");
	}
	// /start blocks until the login URL appears or the node is ready.
	return await controlRequest("/start", {
		method: "POST",
		body: { hostname, port, dataDir: join(dataDir, "tsnet") },
		timeoutMs: 45_000,
	}).catch((error) => ({
		running: false,
		error: error instanceof Error ? error.message : String(error),
	}));
}

export async function tailscaleStop(): Promise<void> {
	if (!await controlReachable()) return;
	await controlRequest("/stop", { method: "POST", timeoutMs: 10_000 }).catch(() => undefined);
}
