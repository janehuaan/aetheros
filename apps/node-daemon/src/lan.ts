import { randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { databasePath, assertNodeWritesEnabled } from "./paths.js";
import { getAppSettings, updateAppSettings } from "./conversation-config.js";

const PAIR_CODE_KEY = "lan:pairing";
const DEVICES_KEY = "lan:devices";
const DEFAULT_PORT = 8765;
const PAIR_TTL_SECONDS = 300;
const MAX_PAIR_ATTEMPTS = 5;
const PAIR_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 1024;
const EVENT_BATCH_MS = 200;

type LanSocket = {
	readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
};
type WebSocketServerLike = {
	on(event: string, listener: (...args: unknown[]) => void): void;
	close(callback?: () => void): void;
};
type WebSocketServerConstructor = new (options: Record<string, unknown>) => WebSocketServerLike;
type LanClient = { socket: LanSocket; token: string; watched: Set<string>; batch: unknown[] };
type LanCallbacks = {
	listSessions: () => Promise<Array<{ sessionId: string }>>;
	watch: (sessionId: string, since?: number) => Promise<unknown>;
	prompt: (sessionId: string, text: string) => Promise<unknown>;
	abort: (sessionId: string) => boolean;
	pendingApprovals: () => Array<Record<string, unknown>>;
	respondApproval: (sessionId: string, requestId: string, approved: boolean, remember: boolean) => boolean;
};

const require = createRequire(import.meta.url);
const WebSocketServer = (require("ws") as { WebSocketServer: WebSocketServerConstructor }).WebSocketServer;
const pairAttempts = new Map<string, number[]>();
const clients = new Set<LanClient>();
let lanServer: WebSocketServerLike | undefined;
let lanHttpServer: HttpServer | undefined;
let batchTimer: NodeJS.Timeout | undefined;
let authTimer: NodeJS.Timeout | undefined;

function db(): DatabaseSync {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const connection = new DatabaseSync(databasePath);
	connection.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
	return connection;
}

function readKey(key: string): string | undefined {
	const connection = db();
	try { return (connection.prepare("SELECT value FROM key_values WHERE key=?").get(key) as { value?: string } | undefined)?.value; }
	finally { connection.close(); }
}

function writeKey(key: string, value: string): void {
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
			.run(key, value, new Date().toISOString());
	} finally { connection.close(); }
}

function devices(): string[] {
	try {
		const parsed: unknown = JSON.parse(readKey(DEVICES_KEY) ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
	} catch { return []; }
}

function consumePairingAttempt(ip: string): boolean {
	const now = Date.now();
	for (const [address, attempts] of pairAttempts) {
		const recent = attempts.filter((at) => now - at < PAIR_WINDOW_MS);
		if (recent.length) pairAttempts.set(address, recent); else pairAttempts.delete(address);
	}
	if (!pairAttempts.has(ip) && pairAttempts.size >= MAX_TRACKED_IPS) return false;
	const recent = pairAttempts.get(ip) ?? [];
	if (recent.length >= MAX_PAIR_ATTEMPTS) return false;
	recent.push(now);
	pairAttempts.set(ip, recent);
	return true;
}

function send(socket: LanSocket, payload: unknown): void {
	if (socket.readyState === 1) socket.send(JSON.stringify(payload));
}

function parseFrame(value: unknown): Record<string, unknown> | undefined {
	try {
		const raw = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
	} catch { return undefined; }
}

async function authorize(frame: Record<string, unknown>): Promise<string | undefined> {
	if (typeof frame.token === "string" && devices().includes(frame.token)) return frame.token;
	if (typeof frame.code !== "string") return undefined;
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.exec("BEGIN IMMEDIATE");
		const codeRow = connection.prepare("SELECT value FROM key_values WHERE key=?").get(PAIR_CODE_KEY) as { value?: string } | undefined;
		let pair: Record<string, unknown> = {};
		try { pair = JSON.parse(codeRow?.value ?? "{}") as Record<string, unknown>; } catch { /* invalid or absent code */ }
		if (pair.code !== frame.code || typeof pair.expires !== "number" || Math.floor(Date.now() / 1000) > pair.expires) {
			connection.exec("ROLLBACK");
			return undefined;
		}
		const devicesRow = connection.prepare("SELECT value FROM key_values WHERE key=?").get(DEVICES_KEY) as { value?: string } | undefined;
		let known: string[] = [];
		try { const parsed: unknown = JSON.parse(devicesRow?.value ?? "[]"); if (Array.isArray(parsed)) known = parsed.filter((item): item is string => typeof item === "string"); } catch { /* reset invalid list */ }
		const token = randomUUID();
		known.push(token);
		const now = new Date().toISOString();
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(DEVICES_KEY, JSON.stringify(known), now);
		connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(PAIR_CODE_KEY, "", now);
		connection.exec("COMMIT");
		return token;
	} catch (error) {
		try { connection.exec("ROLLBACK"); } catch { /* no open transaction */ }
		throw error;
	} finally { connection.close(); }
}

export async function getLanStatus(): Promise<Record<string, unknown>> {
	const settings = await getAppSettings();
	let code: string | null = null;
	try {
		const value = JSON.parse(readKey(PAIR_CODE_KEY) ?? "{}") as Record<string, unknown>;
		if (typeof value.code === "string") code = value.code;
	} catch { /* no valid pending code */ }
	return { enabled: settings.lanEnabled === true, port: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT, pairedDevices: devices().length, code };
}

export async function setLanEnabled(enabled: boolean): Promise<Record<string, unknown>> {
	const settings = await getAppSettings();
	await updateAppSettings({ lanEnabled: enabled, lanPort: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT });
	return getLanStatus();
}

export async function beginLanPairing(): Promise<{ code: string; expiresInSec: number }> {
	const settings = await getAppSettings();
	await updateAppSettings({ lanEnabled: true, lanPort: typeof settings.lanPort === "number" ? settings.lanPort : DEFAULT_PORT });
	const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
	writeKey(PAIR_CODE_KEY, JSON.stringify({ code, expires: Math.floor(Date.now() / 1000) + PAIR_TTL_SECONDS }));
	return { code, expiresInSec: PAIR_TTL_SECONDS };
}

export function revokeLanDevices(): { revoked: boolean } {
	assertNodeWritesEnabled();
	const connection = db();
	try {
		connection.exec("BEGIN IMMEDIATE");
		const now = new Date().toISOString();
		for (const [key, value] of [[DEVICES_KEY, "[]"], [PAIR_CODE_KEY, ""]]) {
			connection.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(key, value, now);
		}
		connection.exec("COMMIT");
	} catch (error) { try { connection.exec("ROLLBACK"); } catch { /* no open transaction */ } throw error; }
	finally { connection.close(); }
	for (const client of clients) client.socket.close(4001, "paired devices revoked");
	return { revoked: true };
}

const APPROVALS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<title>AetherOS · 审批</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0b1116;color:#e6edf3;font:15px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;padding:18px calc(16px + env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left))}
h1{font-size:18px;margin:0 0 4px}p.sub{color:#8b98a5;font-size:12.5px;margin:0 0 16px}
.card{background:#131b22;border:1px solid #26313b;border-radius:14px;padding:14px;margin:0 0 12px}
.row{display:flex;gap:10px;justify-content:space-between;align-items:flex-start}.title{font-weight:650;font-size:14px;word-break:break-word}.meta{color:#8b98a5;font-size:11.5px;margin-top:4px;word-break:break-word}
pre{background:#0b1116;border:1px solid #26313b;border-radius:8px;padding:8px;font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}
.actions{display:flex;gap:8px;margin-top:10px}button{border:0;border-radius:9px;padding:9px 14px;font:inherit;font-weight:600;flex:1}
.approve{background:#1f8a5b;color:#fff}.deny{background:#2a333d;color:#e6edf3}
input{width:100%;padding:12px;border-radius:10px;border:1px solid #26313b;background:#0b1116;color:#fff;font:inherit;letter-spacing:6px;text-align:center;font-size:22px}
#pair{display:flex;flex-direction:column;gap:10px;max-width:360px;margin:40px auto}
#status{font-size:12px;color:#8b98a5;min-height:18px}.err{color:#f87171}
#empty{color:#8b98a5;text-align:center;padding:32px 0;font-size:13px}
</style></head><body>
<h1>AetherOS 审批</h1><p class="sub">手机与 Mac 同一局域网。首次需输入 Mac 上生成的 6 位配对码。</p>
<div id="pair"><input id="code" inputmode="numeric" maxlength="6" placeholder="配对码" autocomplete="one-time-code" /><button class="approve" id="pairBtn">连接</button><div id="status"></div></div>
<main id="list" hidden></main>
<script>
var $=function(s){return document.querySelector(s)};var ws=null,token=localStorage.getItem('aether.lan.token')||'',timer=null,seq=0,pending={};
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function setStatus(t,isErr){var el=$('#status');el.textContent=t||'';el.className=isErr?'err':''}
function connect(first){if(ws){try{ws.close()}catch(e){}}ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host);ws.onopen=function(){ws.send(JSON.stringify(first))};ws.onerror=function(){setStatus('连接失败，请确认同一局域网并已开启 LAN',true)};ws.onclose=function(){clearInterval(timer);timer=null;if(token)setTimeout(function(){connect({token:token})},1500)};ws.onmessage=function(ev){var msg;try{msg=JSON.parse(ev.data)}catch(e){return}
 if(msg.type==='paired'){token=msg.token;localStorage.setItem('aether.lan.token',token);$('#pair').hidden=true;$('#list').hidden=false;setStatus('');refresh();timer=setInterval(refresh,4000);return}
 if(msg.type==='error'){setStatus(msg.error==='bad_code'?'配对码错误或已过期':'连接被拒绝：'+msg.error,true);if(msg.error==='bad_code'||msg.error==='pairing_rate_limited')localStorage.removeItem('aether.lan.token');return}
 if(msg.id&&pending[msg.id]){var cb=pending[msg.id];delete pending[msg.id];cb(msg);return}}}
function req(type,extra){return new Promise(function(resolve){if(!ws||ws.readyState!==1)return resolve({ok:false,error:'未连接'});var id='r'+(++seq);pending[id]=resolve;var frame={id:id,type:type};for(var k in extra)frame[k]=extra[k];ws.send(JSON.stringify(frame));setTimeout(function(){if(pending[id]){delete pending[id];resolve({ok:false,error:'超时'})}},8000)})}
function refresh(){req('lan_pending_approvals').then(function(r){if(!r.ok){if(/revoked|invalid|pair/i.test(r.error||'')){localStorage.removeItem('aether.lan.token');location.reload()}return}render((r.data&&r.data.approvals)||[])})}
function render(items){var list=$('#list');list.innerHTML='';if(!items.length){list.innerHTML='<div id="empty">当前没有待审批操作 ✓</div>';return}
 items.forEach(function(it){var card=document.createElement('div');card.className='card';var args=JSON.stringify(it.arguments||{},null,2);card.innerHTML='<div class="row"><div><div class="title">'+esc(it.toolName)+' · 风险 '+Number(it.riskScore||0).toFixed(2)+'</div><div class="meta">'+esc(it.prompt)+'</div></div></div>'+((it.reasons&&it.reasons.length)?'<div class="meta">'+it.reasons.map(esc).join(' · ')+'</div>':'')+'<pre>'+esc(args.length>2000?args.slice(0,2000)+'…':args)+'</pre><div class="actions"><button class="approve">批准</button><button class="deny">忽略</button></div>';var btns=card.querySelectorAll('button');btns[0].onclick=function(){decide(it,true)};btns[1].onclick=function(){decide(it,false)};list.appendChild(card)})}
function decide(it,approved){req('lan_respond_approval',{sessionId:it.sessionId,requestId:it.requestId,approved:approved,remember:false}).then(function(r){if(!r.ok)setStatus(r.error||'操作失败',true);refresh()})}
document.getElementById('pairBtn').onclick=function(){var code=$('#code').value.trim();if(!/^\d{6}$/.test(code)){setStatus('请输入 6 位配对码',true);return}setStatus('连接中…');connect({code:code})};
if(token){connect({token:token})}else{$('#list').hidden=true}
</script></body></html>`;

export async function startLanServer(callbacks: LanCallbacks): Promise<void> {
	const settings = await getAppSettings();
	if (settings.lanEnabled !== true || lanServer) return;
	const port = typeof settings.lanPort === "number" && Number.isInteger(settings.lanPort) && settings.lanPort > 0 && settings.lanPort <= 65535 ? settings.lanPort : DEFAULT_PORT;
	const httpServer = createServer((request, response) => {
		if (request.url === "/approvals" || request.url === "/approvals/") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
			response.end(APPROVALS_HTML);
			return;
		}
		if (request.url === "/" || request.url?.startsWith("/approvals?")) {
			response.writeHead(302, { location: "/approvals" }); response.end(); return;
		}
		response.writeHead(404, { "content-type": "text/plain" }); response.end("Not found");
	});
	const server = new WebSocketServer({ server: httpServer, maxPayload: 1024 * 1024, perMessageDeflate: false });
	lanServer = server;
	lanHttpServer = httpServer;
	httpServer.listen(port, "0.0.0.0", () => console.log(`[lan] WebSocket + approvals UI on 0.0.0.0:${port}/approvals`));
	server.on("error", (error: unknown) => console.error(`[lan] listener unavailable: ${error instanceof Error ? error.message : String(error)}`));
	server.on("connection", (socketValue: unknown, requestValue: unknown) => {
		const socket = socketValue as LanSocket;
		const request = requestValue as { socket?: { remoteAddress?: string } };
		const ip = request.socket?.remoteAddress ?? "unknown";
		void (async () => {
			let pairFrame: Record<string, unknown> | undefined;
			try {
				pairFrame = await new Promise<Record<string, unknown> | undefined>((resolvePromise, reject) => {
					const timer = setTimeout(() => reject(new Error("pairing frame timeout")), 5000);
					socket.once("message", (raw: unknown, isBinary?: unknown) => { clearTimeout(timer); resolvePromise(isBinary === true ? undefined : parseFrame(raw)); });
					socket.once("close", () => { clearTimeout(timer); reject(new Error("socket closed before pairing")); });
				});
				if (!pairFrame) throw new Error("invalid pairing frame");
				if ("code" in pairFrame && !consumePairingAttempt(ip)) { send(socket, { type: "error", error: "pairing_rate_limited" }); socket.close(4003, "pairing rate limited"); return; }
				const token = await authorize(pairFrame);
				if (!token) { send(socket, { type: "error", error: "bad_code" }); socket.close(4003, "pairing rejected"); return; }
				send(socket, { type: "paired", token });
				const client: LanClient = { socket, token, watched: new Set(), batch: [] };
				clients.add(client);
				const cleanup = () => clients.delete(client);
				socket.on("close", cleanup);
				socket.on("error", cleanup);
				socket.on("message", (raw: unknown, isBinary?: unknown) => { if (isBinary !== true) void handleRequest(client, parseFrame(raw), callbacks); });
			} catch (error) {
				console.warn(`[lan] client ${ip} disconnected: ${error instanceof Error ? error.message : String(error)}`);
				socket.close(4003, "pairing failed");
			}
		})();
	});
	batchTimer = setInterval(() => {
		for (const client of clients) if (client.batch.length) { send(client.socket, { type: "lan_events", events: client.batch }); client.batch = []; }
	}, EVENT_BATCH_MS);
	authTimer = setInterval(() => {
		const known = new Set(devices());
		for (const client of clients) if (!known.has(client.token)) client.socket.close(4001, "paired device revoked");
	}, 1000);
}

async function handleRequest(client: LanClient, request: Record<string, unknown> | undefined, callbacks: LanCallbacks): Promise<void> {
	if (!request) return;
	const id = typeof request.id === "string" ? request.id : "";
	const kind = typeof request.type === "string" ? request.type : "";
	try {
		if (!devices().includes(client.token)) throw new Error("paired device was revoked");
		let data: unknown;
		switch (kind) {
			case "lan_ping": data = { pong: true }; break;
			case "lan_watch": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (!sessionId) throw new Error("sessionId required");
				if (!(await callbacks.listSessions()).some((session) => session.sessionId === sessionId)) throw new Error(`unknown session: ${sessionId}`);
				client.watched.add(sessionId);
				data = { watching: true, snapshot: await callbacks.watch(sessionId, typeof request.since === "number" ? request.since : undefined) };
				break;
			}
			case "lan_prompt": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				const text = typeof request.text === "string" ? request.text : "";
				if (!sessionId) throw new Error("sessionId required");
				if (!text.trim() || Buffer.byteLength(text) > 32_000) throw new Error("prompt must be non-empty and at most 32000 bytes");
				data = await callbacks.prompt(sessionId, text);
				break;
			}
			case "lan_abort": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (!sessionId) throw new Error("sessionId required");
				data = { aborted: callbacks.abort(sessionId) };
				break;
			}
			case "lan_pending_approvals": {
				data = { approvals: callbacks.pendingApprovals() };
				break;
			}
			case "lan_respond_approval": {
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				const requestId = typeof request.requestId === "string" ? request.requestId : "";
				if (!sessionId || !requestId) throw new Error("sessionId and requestId required");
				data = { accepted: callbacks.respondApproval(sessionId, requestId, request.approved === true, request.remember === true) };
				break;
			}
			default: throw new Error(`unknown request: ${kind}`);
		}
		send(client.socket, { id, ok: true, data });
	} catch (error) {
		send(client.socket, { id, ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

export function publishLanEvent(sessionId: string, event: unknown): void {
	for (const client of clients) if (client.watched.has(sessionId)) client.batch.push({ sessionId, event });
}

export async function stopLanServer(): Promise<void> {
	if (batchTimer) clearInterval(batchTimer);
	if (authTimer) clearInterval(authTimer);
	batchTimer = undefined;
	authTimer = undefined;
	for (const client of clients) client.socket.close(1001, "Node daemon shutting down");
	clients.clear();
	const server = lanServer;
	lanServer = undefined;
	if (server) await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
	const httpServer = lanHttpServer;
	lanHttpServer = undefined;
	if (httpServer) await new Promise<void>((resolvePromise) => httpServer.close(() => resolvePromise()));
}
