import { useEffect, useState } from "react";
import { desktopApi } from "../../../../../api";
import { AppAuthSection } from "./app-auth-section";
import type {
	ConversationCapabilities,
	McpConnectorAudit,
	McpServerFormConfig,
	McpServerProbeResult,
	McpServerSummary,
	McpTransport,
} from "../../../../../types";
import {
	Cable,
	CheckCircle2,
	Shield,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	Store,
	Trash2,
	X,
} from "../../../../icons";

const STATUS_LABELS: Record<McpServerSummary["status"], string> = {
	configured: "已配置",
	disabled: "已停用",
	starting: "连接中",
	connected: "已连接",
	disconnected: "等待下次运行",
	approval_required: "等待授权",
	error: "连接失败",
};

const TRANSPORT_LABELS: Record<McpTransport, string> = {
	stdio: "Stdio 本地进程",
	"streamable-http": "Streamable HTTP",
	http: "HTTP",
	sse: "SSE",
};

interface KeyValuePair {
	key: string;
	value: string;
}

interface EditorState {
	previousName?: string;
	name: string;
	transport: McpTransport;
	command: string;
	argsText: string;
	url: string;
	exposure: "direct" | "deferred";
	timeoutMs: string;
	enabled: boolean;
	envRows: KeyValuePair[];
	headerRows: KeyValuePair[];
}

function createEmptyEditor(): EditorState {
	return {
		name: "",
		transport: "stdio",
		command: "npx",
		argsText: "-y\n",
		url: "",
		exposure: "deferred",
		timeoutMs: "30000",
		enabled: true,
		envRows: [],
		headerRows: [],
	};
}

function editorFromConfig(config: McpServerFormConfig): EditorState {
	const transport: McpTransport = config.transport ?? (config.command ? "stdio" : "http");
	return {
		previousName: config.name,
		name: config.name,
		transport,
		command: config.command ?? "",
		argsText: (config.args ?? []).join("\n"),
		url: config.url ?? "",
		exposure: config.exposure ?? "deferred",
		timeoutMs: String(config.timeoutMs ?? 30_000),
		enabled: config.enabled !== false && config.disabled !== true,
		envRows: Object.entries(config.env ?? {}).map(([key, value]) => ({ key, value })),
		headerRows: Object.entries(config.headers ?? {}).map(([key, value]) => ({ key, value })),
	};
}

function rowsToRecord(rows: KeyValuePair[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const row of rows) {
		const key = row.key.trim();
		if (key) out[key] = row.value;
	}
	return out;
}

export function McpSettings({
	capabilities,
	instanceId,
	disabled = false,
	onCapabilitiesChange,
	onOpenMarketplace,
}: {
	capabilities: ConversationCapabilities["mcp"];
	instanceId?: string;
	disabled?: boolean;
	onCapabilitiesChange?: (next: ConversationCapabilities) => void;
	onOpenMarketplace?: () => void;
}) {
	const [snapshot, setSnapshot] = useState(capabilities);
	const [content, setContent] = useState<string>();
	const [editor, setEditor] = useState<EditorState | null>(null);
	const [busy, setBusy] = useState(false);
	const [probingServer, setProbingServer] = useState<string | null>(null);
	const [probeResults, setProbeResults] = useState<Record<string, McpServerProbeResult>>({});
	const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
	const [error, setError] = useState<string>();
	const [authNotice, setAuthNotice] = useState<string>();
	const [auditing, setAuditing] = useState(false);
	const [audit, setAudit] = useState<McpConnectorAudit | null>(null);
	const [auditOpen, setAuditOpen] = useState(false);

	useEffect(() => setSnapshot(capabilities), [capabilities]);

	function applyCapabilities(next: ConversationCapabilities) {
		setSnapshot(next.mcp);
		onCapabilitiesChange?.(next);
	}

	async function openRawConfiguration() {
		setBusy(true);
		setError(undefined);
		setEditor(null);
		try {
			setContent((await desktopApi.getMcpConfiguration()).content);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	async function saveRawConfiguration() {
		if (content === undefined) return;
		setBusy(true);
		setError(undefined);
		try {
			const result = await desktopApi.saveMcpConfiguration(content, instanceId);
			applyCapabilities(result);
			setContent(undefined);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	function openAddForm() {
		setContent(undefined);
		setError(undefined);
		setEditor(createEmptyEditor());
	}

	async function openEditForm(serverName: string) {
		setBusy(true);
		setError(undefined);
		setContent(undefined);
		try {
			const { servers } = await desktopApi.listMcpServers();
			const found = servers.find((item) => item.name === serverName);
			if (!found) {
				setError(`未找到 MCP 服务配置「${serverName}」`);
				return;
			}
			setEditor(editorFromConfig(found));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	async function saveVisualForm() {
		if (!editor) return;
		const trimmedName = editor.name.trim();
		if (!trimmedName) {
			setError("请填写 MCP 服务名称");
			return;
		}
		if (editor.transport === "stdio" && !editor.command.trim()) {
			setError("Stdio 服务必须填写启动命令（如 npx、uvx 或可执行路径）");
			return;
		}
		if (editor.transport !== "stdio" && !editor.url.trim()) {
			setError("远程 HTTP / SSE 服务必须填写合法的 URL");
			return;
		}
		const parsedTimeout = Number.parseInt(editor.timeoutMs.trim(), 10);
		const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 30_000;
		const args = editor.argsText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);

		const payload: McpServerFormConfig = {
			name: trimmedName,
			transport: editor.transport,
			enabled: editor.enabled,
			disabled: !editor.enabled,
			exposure: editor.exposure,
			timeoutMs,
			...(editor.transport === "stdio"
				? {
						command: editor.command.trim(),
						args,
						env: rowsToRecord(editor.envRows),
					}
				: {
						url: editor.url.trim(),
						headers: rowsToRecord(editor.headerRows),
					}),
		};

		setBusy(true);
		setError(undefined);
		try {
			const result = await desktopApi.upsertMcpServer(payload, editor.previousName, instanceId);
			applyCapabilities(result);
			setEditor(null);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	async function handleToggle(server: McpServerSummary) {
		const currentlyEnabled = server.enabled !== false && server.status !== "disabled";
		setBusy(true);
		setError(undefined);
		try {
			const result = await desktopApi.toggleMcpServer(server.name, !currentlyEnabled, instanceId);
			applyCapabilities(result);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	async function handleDelete(serverName: string) {
		if (!confirm(`确定删除 MCP 服务「${serverName}」？`)) return;
		setBusy(true);
		setError(undefined);
		try {
			const result = await desktopApi.deleteMcpServer(serverName, instanceId);
			applyCapabilities(result);
			setProbeResults((prev) => {
				const next = { ...prev };
				delete next[serverName];
				return next;
			});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	useEffect(() => {
		const onReload = () => void refresh();
		window.addEventListener("aether:refresh-settings", onReload);
		return () => window.removeEventListener("aether:refresh-settings", onReload);
	}, [refresh]);

	async function handleAuthorize(serverName: string) {
		setBusy(true);
		setAuthNotice(undefined);
		try {
			const result = await desktopApi.authorizeMcpServer(serverName);
			if (result.status === "authorized") setAuthNotice(`${serverName} 已授权`);
			else if (result.authorizeUrl) setAuthNotice(`已在浏览器打开 ${serverName} 的授权页，完成后自动重连`);
			else setAuthNotice(`${serverName} 需要授权，但没能取得授权地址`);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	async function handleAudit() {
		setAuditing(true);
		setError(undefined);
		try {
			const result = await desktopApi.auditMcpConnectors(instanceId);
			setAudit(result);
			setAuditOpen(true);
			const latest = await desktopApi.getConversationCapabilities(instanceId);
			applyCapabilities(latest);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setAuditing(false);
		}
	}

	async function handleProbe(serverName: string) {
		setProbingServer(serverName);
		setError(undefined);
		try {
			const probe = await desktopApi.testMcpServer(serverName, instanceId);
			setProbeResults((prev) => ({ ...prev, [serverName]: probe }));
			setExpandedTools((prev) => ({ ...prev, [serverName]: probe.ok && probe.tools.length > 0 }));
			const latest = await desktopApi.getConversationCapabilities(instanceId);
			applyCapabilities(latest);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setProbingServer(null);
		}
	}

	async function refresh() {
		setBusy(true);
		setError(undefined);
		try {
			const latest = await desktopApi.getConversationCapabilities(instanceId);
			applyCapabilities(latest);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(false);
		}
	}

	const updateKeyValueRow = (
		field: "envRows" | "headerRows",
		index: number,
		key: "key" | "value",
		val: string,
	) => {
		setEditor((current) => {
			if (!current) return current;
			const nextRows = current[field].map((row, idx) => (idx === index ? { ...row, [key]: val } : row));
			return { ...current, [field]: nextRows };
		});
	};

	const addKeyValueRow = (field: "envRows" | "headerRows") => {
		setEditor((current) => (current ? { ...current, [field]: [...current[field], { key: "", value: "" }] } : current));
	};

	const removeKeyValueRow = (field: "envRows" | "headerRows", index: number) => {
		setEditor((current) =>
			current ? { ...current, [field]: current[field].filter((_, idx) => idx !== index) } : current,
		);
	};

	return (
		<section className="settings-section-card">
			<div className="settings-section-card-header">
				<div className="settings-section-card-header-left">
					<div className="settings-section-card-icon">
						<Cable size={18} />
					</div>
					<div className="settings-section-card-title">
						<h3>MCP 服务</h3>
						<span>原生内置连接池与 tool_search 按需工具发现，支持 Stdio / Streamable HTTP / SSE 协议</span>
					</div>
				</div>
				<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
					<button type="button" className="button secondary" disabled={busy || auditing} onClick={() => void refresh()}>
						<RefreshCw size={14} className={busy ? "spin" : ""} />刷新状态
					</button>
					<button
						type="button"
						className="button secondary"
						disabled={busy || auditing || disabled}
						onClick={() => void handleAudit()}
						title="逐个启动并实际调用一次每个服务，报告启动耗时、工具数和错误"
					>
						{auditing ? <RefreshCw size={14} className="spin" /> : <CheckCircle2 size={14} />}
						<span>{auditing ? "体检中..." : "一键体检"}</span>
					</button>
					{authNotice && <span style={{ fontSize: 12, color: "var(--text-secondary)", alignSelf: "center" }}>{authNotice}</span>}
					{onOpenMarketplace && (
						<button type="button" className="button secondary" disabled={busy} onClick={onOpenMarketplace}>
							<Store size={14} />从市场添加
						</button>
					)}
					<button type="button" className="button secondary" disabled={busy || disabled} onClick={() => void openRawConfiguration()}>
						配置服务
					</button>
					<button type="button" className="button primary" disabled={busy || disabled} onClick={openAddForm}>
						<Plus size={14} />新增服务
					</button>
				</div>
			</div>

			<div className="settings-section-card-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
				<AppAuthSection />

				{/* Connectors audit report */}
				{audit && auditOpen && (
					<div
						style={{
							padding: 14,
							borderRadius: 10,
							background: "var(--bg-muted)",
							border: "1px solid var(--border)",
							display: "flex",
							flexDirection: "column",
							gap: 10,
						}}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
							<strong style={{ fontSize: 13 }}>
								连接器体检报告 ·{" "}
								{new Date(audit.auditAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
							</strong>
							<div style={{ display: "flex", gap: 8 }}>
								<span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
									{audit.summary.connected}/{audit.summary.total} 可用 ·{" "}
									{audit.summary.warmFromPool} 来自连接池
								</span>
								<button type="button" className="icon-button quiet" onClick={() => setAuditOpen(false)}>
									<X size={14} />
								</button>
							</div>
						</div>
						<table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
							<thead>
								<tr style={{ color: "var(--text-secondary)", textAlign: "left" }}>
									<th style={{ padding: "4px 8px" }}>服务</th>
									<th style={{ padding: "4px 8px" }}>状态</th>
									<th style={{ padding: "4px 8px" }}>工具数</th>
									<th style={{ padding: "4px 8px" }}>耗时</th>
									<th style={{ padding: "4px 8px" }}>真实调用</th>
									<th style={{ padding: "4px 8px" }}>错误</th>
								</tr>
							</thead>
							<tbody>
								{audit.servers.map((server) => (
									<tr key={server.name} style={{ borderTop: "1px solid var(--border-subtle)" }}>
										<td style={{ padding: "4px 8px", fontWeight: 600 }}>{server.name}</td>
										<td style={{ padding: "4px 8px" }}>
											<span style={{ color: server.status === "connected" ? "#22c55e" : server.status === "error" ? "#ef4444" : "var(--text-secondary)" }}>
												{STATUS_LABELS[server.status] ?? server.status}
											</span>
										</td>
										<td style={{ padding: "4px 8px" }}>{server.toolCount}</td>
										<td style={{ padding: "4px 8px", fontFamily: "var(--font-mono)" }}>{server.latencyMs}ms</td>
										<td style={{ padding: "4px 8px" }}>
											{server.probe ? (
												<span style={{ color: server.probe.ok ? "#22c55e" : "#ef4444" }}>
													{server.probe.tool} · {server.probe.ok ? "成功" : "失败"} · {server.probe.ms}ms
												</span>
											) : server.status === "connected" ? "未探测" : "—"}
										</td>
										<td style={{ padding: "4px 8px", color: "var(--danger)", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis" }}>
											{server.probe?.error ?? server.error ?? ""}
										</td>
									</tr>
								))}
							</tbody>
						</table>
						{audit.pool.cooldowns.length > 0 && (
							<p style={{ fontSize: 11, color: "var(--text-tertiary)", margin: 0 }}>
								失败冷却中（{audit.pool.cooldowns.length}）：{audit.pool.cooldowns.map((c) => c.key.split("\0").at(-1)).join("、")}
							</p>
						)}
					</div>
				)}

				{/* Structured Visual Create / Edit Form */}
				{editor && (
					<div
						style={{
							padding: 16,
							borderRadius: 10,
							background: "var(--bg-muted)",
							border: "1px solid var(--accent)",
							display: "flex",
							flexDirection: "column",
							gap: 12,
						}}
					>
						<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
							<strong style={{ fontSize: 13 }}>
								{editor.previousName ? `编辑 MCP 服务：${editor.previousName}` : "新增 MCP 服务"}
							</strong>
							<button type="button" className="icon-button quiet" onClick={() => setEditor(null)} title="关闭表单">
								<X size={15} />
							</button>
						</div>

						<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
							<div>
								<label htmlFor="mcp-form-name" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									服务名称 *
								</label>
								<input
									id="mcp-form-name"
									type="text"
									className="input"
									style={{ width: "100%", fontSize: 12, padding: "6px 10px" }}
									placeholder="例如: filesystem、github、context7"
									value={editor.name}
									onChange={(e) => setEditor({ ...editor, name: e.target.value })}
									disabled={busy || disabled}
								/>
							</div>

							<div>
								<label htmlFor="mcp-form-transport" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									传输协议
								</label>
								<select
									id="mcp-form-transport"
									className="input"
									style={{ width: "100%", fontSize: 12, padding: "6px 10px", background: "var(--bg)" }}
									value={editor.transport}
									onChange={(e) => setEditor({ ...editor, transport: e.target.value as McpTransport })}
									disabled={busy || disabled}
								>
									<option value="stdio">Stdio 本地命令行进程</option>
									<option value="streamable-http">Streamable HTTP（推荐远程）</option>
									<option value="http">HTTP</option>
									<option value="sse">SSE（Server-Sent Events）</option>
								</select>
							</div>
						</div>

						{editor.transport === "stdio" ? (
							<>
								<div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 10 }}>
									<div>
										<label htmlFor="mcp-form-command" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
											启动命令 *
										</label>
										<input
											id="mcp-form-command"
											type="text"
											className="input"
											style={{ width: "100%", fontSize: 12, padding: "6px 10px", fontFamily: "var(--font-mono)" }}
											placeholder="npx / uvx / node / python3"
											value={editor.command}
											onChange={(e) => setEditor({ ...editor, command: e.target.value })}
											disabled={busy || disabled}
										/>
									</div>
									<div>
										<label htmlFor="mcp-form-args" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
											命令参数（每行一个参数）
										</label>
										<textarea
											id="mcp-form-args"
											rows={3}
											spellCheck={false}
											className="input"
											style={{ width: "100%", fontSize: 12, padding: "6px 10px", fontFamily: "var(--font-mono)" }}
											placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/Users/me/workspace"}
											value={editor.argsText}
											onChange={(e) => setEditor({ ...editor, argsText: e.target.value })}
											disabled={busy || disabled}
										/>
									</div>
								</div>

								<div>
									<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
										<span style={{ fontSize: 11, color: "var(--text-secondary)" }}>环境变量 (env)</span>
										<button
											type="button"
											className="button secondary"
											style={{ padding: "2px 8px", fontSize: 11 }}
											onClick={() => addKeyValueRow("envRows")}
										>
											<Plus size={11} />添加环境变量
										</button>
									</div>
									{editor.envRows.map((row, idx) => (
										<div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 1.5fr auto", gap: 6, marginBottom: 6 }}>
											<input
												type="text"
												className="input"
												style={{ fontSize: 12, padding: "5px 8px", fontFamily: "var(--font-mono)" }}
												placeholder="变量名，如 GITHUB_PERSONAL_ACCESS_TOKEN"
												value={row.key}
												onChange={(e) => updateKeyValueRow("envRows", idx, "key", e.target.value)}
											/>
											<input
												type="password"
												className="input"
												style={{ fontSize: 12, padding: "5px 8px", fontFamily: "var(--font-mono)" }}
												placeholder="变量值"
												value={row.value}
												onChange={(e) => updateKeyValueRow("envRows", idx, "value", e.target.value)}
											/>
											<button
												type="button"
												className="icon-button quiet danger"
												onClick={() => removeKeyValueRow("envRows", idx)}
												title="删除此项"
											>
												<Trash2 size={12} />
											</button>
										</div>
									))}
								</div>
							</>
						) : (
							<>
								<div>
									<label htmlFor="mcp-form-url" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
										服务地址 URL *
									</label>
									<input
										id="mcp-form-url"
										type="url"
										className="input"
										style={{ width: "100%", fontSize: 12, padding: "6px 10px", fontFamily: "var(--font-mono)" }}
										placeholder="https://mcp.example.com/mcp"
										value={editor.url}
										onChange={(e) => setEditor({ ...editor, url: e.target.value })}
										disabled={busy || disabled}
									/>
								</div>

								<div>
									<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
										<span style={{ fontSize: 11, color: "var(--text-secondary)" }}>请求头 (headers)</span>
										<button
											type="button"
											className="button secondary"
											style={{ padding: "2px 8px", fontSize: 11 }}
											onClick={() => addKeyValueRow("headerRows")}
										>
											<Plus size={11} />添加请求头
										</button>
									</div>
									{editor.headerRows.map((row, idx) => (
										<div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 1.5fr auto", gap: 6, marginBottom: 6 }}>
											<input
												type="text"
												className="input"
												style={{ fontSize: 12, padding: "5px 8px", fontFamily: "var(--font-mono)" }}
												placeholder="Header 名，如 Authorization"
												value={row.key}
												onChange={(e) => updateKeyValueRow("headerRows", idx, "key", e.target.value)}
											/>
											<input
												type="password"
												className="input"
												style={{ fontSize: 12, padding: "5px 8px", fontFamily: "var(--font-mono)" }}
												placeholder="Header 值，如 Bearer xxx"
												value={row.value}
												onChange={(e) => updateKeyValueRow("headerRows", idx, "value", e.target.value)}
											/>
											<button
												type="button"
												className="icon-button quiet danger"
												onClick={() => removeKeyValueRow("headerRows", idx)}
												title="删除此项"
											>
												<Trash2 size={12} />
											</button>
										</div>
									))}
								</div>
							</>
						)}

						<div style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr auto", gap: 10, alignItems: "end" }}>
							<div>
								<label htmlFor="mcp-form-exposure" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									工具暴露策略（Pi v1.6 tool_search）
								</label>
								<select
									id="mcp-form-exposure"
									className="input"
									style={{ width: "100%", fontSize: 12, padding: "6px 10px", background: "var(--bg)" }}
									value={editor.exposure}
									onChange={(e) => setEditor({ ...editor, exposure: e.target.value as "direct" | "deferred" })}
									disabled={busy || disabled}
								>
									<option value="deferred">按需发现 (deferred) — 仅在需要时检索，节省 Token</option>
									<option value="direct">直接暴露 (direct) — 始终注入全部工具定义</option>
								</select>
							</div>
							<div>
								<label htmlFor="mcp-form-timeout" style={{ fontSize: 11, color: "var(--text-secondary)", display: "block", marginBottom: 4 }}>
									超时时间 (ms)
								</label>
								<input
									id="mcp-form-timeout"
									type="number"
									className="input"
									style={{ width: "100%", fontSize: 12, padding: "6px 10px" }}
									value={editor.timeoutMs}
									onChange={(e) => setEditor({ ...editor, timeoutMs: e.target.value })}
									disabled={busy || disabled}
								/>
							</div>
							<label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, paddingBottom: 6, cursor: "pointer" }}>
								<input
									type="checkbox"
									checked={editor.enabled}
									onChange={(e) => setEditor({ ...editor, enabled: e.target.checked })}
									disabled={busy || disabled}
								/>
								<span>启用服务</span>
							</label>
						</div>

						<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
							<button type="button" className="button secondary" disabled={busy} onClick={() => setEditor(null)}>
								取消
							</button>
							<button type="button" className="button primary" disabled={busy || disabled} onClick={() => void saveVisualForm()}>
								{busy ? "保存中..." : "保存服务"}
							</button>
						</div>
					</div>
				)}

				{/* Raw JSON Configuration Editor */}
				{content !== undefined && (
					<div className="model-form-field">
						<label htmlFor="mcp-configuration">MCP 配置（原始 JSON：agent/mcp_servers.json）</label>
						<textarea
							id="mcp-configuration"
							value={content}
							rows={14}
							spellCheck={false}
							style={{ width: "100%", fontFamily: "var(--font-mono)" }}
							onChange={(event) => setContent(event.target.value)}
							disabled={busy || disabled}
						/>
						<p>支持 JSON 数组或 mcpServers 对象，可配置 stdio、HTTP、Streamable HTTP 和 SSE 服务器。</p>
						<div style={{ display: "flex", gap: 8 }}>
							<button type="button" className="button primary" disabled={busy || disabled} onClick={() => void saveRawConfiguration()}>
								保存配置
							</button>
							<button type="button" className="button secondary" disabled={busy} onClick={() => setContent(undefined)}>
								取消
							</button>
						</div>
					</div>
				)}

				{error && <p role="alert" style={{ color: "var(--danger)", margin: 0, fontSize: 12 }}>{error}</p>}

				{snapshot.servers.length === 0 ? (
					<div className="product-empty" style={{ padding: "24px 16px" }}>
						<Cable size={26} />
						<p style={{ margin: "6px 0 0 0" }}>尚未配置 MCP 服务。连接和工具调用会在运行时请求授权。</p>
					</div>
				) : (
					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						{snapshot.servers.map((server) => {
							const isEnabled = server.enabled !== false && server.status !== "disabled";
							const isProbing = probingServer === server.name;
							const probe = probeResults[server.name];
							const toolList = probe?.tools ?? (server.toolNames ?? []).map((name) => ({ name, description: "" }));
							const isToolsOpen = Boolean(expandedTools[server.name]);

							return (
								<div
									key={server.name}
									className="model-badge-card"
									style={{
										padding: "12px 14px",
										display: "flex",
										flexDirection: "column",
										gap: 8,
										opacity: isEnabled ? 1 : 0.72,
									}}
								>
									<div className="settings-row" style={{ padding: 0, border: "none", alignItems: "flex-start", gap: 12 }}>
										<div style={{ flex: 1, minWidth: 0 }}>
											<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
												<strong style={{ fontSize: 14 }}>{server.name}</strong>
												{server.transport && (
													<span className="model-attr-tag" style={{ fontSize: 10, padding: "1px 6px" }}>
														{TRANSPORT_LABELS[server.transport] ?? server.transport}
													</span>
												)}
												<span className="model-attr-tag" style={{ fontSize: 10, padding: "1px 6px" }}>
													{server.exposure === "direct" ? "直接暴露" : "按需加载 (tool_search)"}
												</span>
												{server.envKeys && server.envKeys.length > 0 && (
													<span className="model-attr-tag" style={{ fontSize: 10, padding: "1px 6px" }}>
														ENV: {server.envKeys.join(", ")}
													</span>
												)}
												{server.headerKeys && server.headerKeys.length > 0 && (
													<span className="model-attr-tag" style={{ fontSize: 10, padding: "1px 6px" }}>
														Headers: {server.headerKeys.join(", ")}
													</span>
												)}
											</div>

											{(server.command || server.url) && (
												<div
													style={{
														marginTop: 4,
														fontSize: 11,
														fontFamily: "var(--font-mono)",
														color: "var(--text-tertiary)",
														wordBreak: "break-all",
													}}
												>
													{server.command
														? `${server.command}${server.args?.length ? ` ${server.args.join(" ")}` : ""}`
														: server.url}
												</div>
											)}

											{server.error && (
												<p role="alert" style={{ color: "var(--danger)", fontSize: 12, margin: "6px 0 0 0" }}>
													{server.error}
												</p>
											)}
										</div>

										<div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0 }}>
											<span
												className={server.status === "connected" ? "provider-badge active" : "model-attr-tag"}
												style={{ fontSize: 11 }}
											>
												{STATUS_LABELS[server.status]} · {server.toolCount} 个工具
											</span>
											<div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
												{server.url && (
													<button
														type="button"
														className="button secondary"
														style={{ padding: "3px 8px", fontSize: 11 }}
														disabled={busy || disabled}
														onClick={() => void handleAuthorize(server.name)}
														title="用 MCP OAuth（动态客户端注册 + PKCE）授权这个远程服务"
													>
														<Shield size={11} />
														<span>OAuth 授权</span>
													</button>
												)}
												<button
													type="button"
													className="button secondary"
													style={{ padding: "3px 8px", fontSize: 11 }}
													disabled={busy || disabled || isProbing || !isEnabled}
													onClick={() => void handleProbe(server.name)}
													title="建立实时连接并枚举该 MCP 服务暴露的工具"
												>
													{isProbing ? <RefreshCw size={11} className="spin" /> : <Play size={11} />}
													<span>{isProbing ? "测试中" : "测试连接"}</span>
												</button>
												<button
													type="button"
													className="button secondary"
													style={{ padding: "3px 8px", fontSize: 11 }}
													disabled={busy || disabled}
													onClick={() => void handleToggle(server)}
												>
													{isEnabled ? "停用" : "启用"}
												</button>
												<button
													type="button"
													className="button secondary"
													style={{ padding: "3px 8px", fontSize: 11 }}
													disabled={busy || disabled}
													onClick={() => void openEditForm(server.name)}
												>
													<Pencil size={11} />
													<span>编辑</span>
												</button>
												<button
													type="button"
													className="icon-button quiet danger"
													disabled={busy || disabled}
													onClick={() => void handleDelete(server.name)}
													title={`删除 MCP 服务 ${server.name}`}
												>
													<Trash2 size={12} />
												</button>
											</div>
										</div>
									</div>

									{/* Probe feedback & discovered tools */}
									{probe && (
										<div
											style={{
												padding: "8px 10px",
												borderRadius: 6,
												fontSize: 12,
												background: probe.ok ? "rgba(34, 197, 94, 0.08)" : "rgba(239, 68, 68, 0.08)",
												border: `1px solid ${probe.ok ? "rgba(34, 197, 94, 0.25)" : "rgba(239, 68, 68, 0.25)"}`,
												color: probe.ok ? "var(--text)" : "var(--danger)",
											}}
										>
											<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
												<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
													{probe.ok && <CheckCircle2 size={13} style={{ color: "#22c55e" }} />}
													{probe.ok
														? `连接成功（${probe.latencyMs}ms），发现 ${probe.toolCount} 个可用工具`
														: `连接失败（${probe.latencyMs}ms）：${probe.error ?? "未知错误"}`}
												</span>
												{toolList.length > 0 && (
													<button
														type="button"
														className="button secondary"
														style={{ padding: "2px 8px", fontSize: 11 }}
														onClick={() => setExpandedTools((prev) => ({ ...prev, [server.name]: !prev[server.name] }))}
													>
														{isToolsOpen ? "收起工具" : `查看 ${toolList.length} 个工具`}
													</button>
												)}
											</div>
										</div>
									)}

									{!probe && toolList.length > 0 && (
										<div>
											<button
												type="button"
												className="button secondary"
												style={{ padding: "2px 8px", fontSize: 11 }}
												onClick={() => setExpandedTools((prev) => ({ ...prev, [server.name]: !prev[server.name] }))}
											>
												{isToolsOpen ? "收起已发现工具" : `查看已发现工具 (${toolList.length})`}
											</button>
										</div>
									)}

									{isToolsOpen && toolList.length > 0 && (
										<div
											style={{
												display: "flex",
												flexWrap: "wrap",
												gap: 6,
												paddingTop: 4,
												borderTop: "1px solid var(--border-subtle)",
											}}
										>
											{toolList.map((tool) => (
												<span
													key={tool.name}
													title={tool.description || tool.name}
													style={{
														fontSize: 11,
														fontFamily: "var(--font-mono)",
														padding: "2px 7px",
														borderRadius: 4,
														background: "var(--bg-muted)",
														border: "1px solid var(--border)",
														color: "var(--text-secondary)",
													}}
												>
													{tool.name}
												</span>
											))}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}

				{snapshot.diagnostics?.map((diagnostic) => (
					<p key={diagnostic} role="alert" style={{ color: "var(--danger)", margin: 0, fontSize: 12 }}>
						{diagnostic}
					</p>
				))}
			</div>
		</section>
	);
}
