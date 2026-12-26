import { type FC, useCallback, useEffect, useState } from "react";
import { desktopApi, type LanStatus, type TailscaleStatus } from "../../../../../api";
import { Check, Globe, Shield, Smartphone } from "../../../../icons";

/**
 * Desktop side of the phone link: turn the LAN server on/off, mint a pairing code,
 * and revoke paired devices. The switch lives in app_settings.json and only takes
 * effect on the next daemon start (the WS server binds once at startup).
 */
export const LanTab: FC = () => {
	const [status, setStatus] = useState<LanStatus | null>(null);
	const [tailscale, setTailscale] = useState<TailscaleStatus | null>(null);
	const [tailscaleBusy, setTailscaleBusy] = useState(false);
	const [tailscaleToast, setTailscaleToast] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [toast, setToast] = useState<string | null>(null);

	const loadTailscale = useCallback(async () => {
		try {
			setTailscale(await desktopApi.tailscaleStatus());
		} catch {
			setTailscale(null);
		}
	}, []);

	useEffect(() => {
		void loadTailscale();
		const timer = setInterval(() => void loadTailscale(), 4000);
		return () => clearInterval(timer);
	}, [loadTailscale]);

	const load = useCallback(async () => {
		try {
			setStatus(await desktopApi.lanStatus());
		} catch {
			/* daemon offline */
		}
	}, []);

	useEffect(() => {
		void load();
		const timer = setInterval(() => void load(), 4000);
		return () => clearInterval(timer);
	}, [load]);

	const flash = (message: string) => {
		setToast(message);
		setTimeout(() => setToast(null), 2600);
	};

	const run = async (action: () => Promise<void>, failure: string) => {
		setBusy(true);
		try {
			await action();
			await load();
		} catch (err) {
			flash(`${failure}：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="settings-scroll-wrapper">
			{toast && (
				<div style={{ padding: "10px 16px", borderRadius: "8px", background: "color-mix(in srgb, var(--accent) 15%, transparent)", color: "var(--accent)", fontSize: "13px", fontWeight: 550, display: "flex", alignItems: "center", gap: "8px" }}>
					<Check size={14} />
					<span>{toast}</span>
				</div>
			)}

			<section className="settings-section-card">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon">
							<Smartphone size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>局域网遥控 (LAN Remote)</h3>
							<span>让同一 WiFi 下的手机实时观看本机会话并发送指令</span>
						</div>
					</div>
				</div>

				<div className="settings-section-card-body">
					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>总开关 (Master switch)</strong>
							<span>关闭时不接受任何局域网连接。修改在守护进程重启后生效</span>
						</div>
						<div className="setting-item-control">
							<label className="modern-switch">
								<input
									type="checkbox"
									checked={Boolean(status?.enabled)}
									disabled={busy || !status}
									onChange={(e) =>
										void run(async () => {
											await desktopApi.lanSetEnabled(e.target.checked);
											flash(e.target.checked ? "已开启，重启守护进程后生效" : "已关闭，重启守护进程后生效");
										}, "切换失败")
									}
								/>
								<span className="modern-slider" />
							</label>
						</div>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>配对码 (Pairing code)</strong>
							<span>6 位数字，5 分钟内有效且一次性；在手机端「连接 Mac」里输入</span>
						</div>
						<div className="setting-item-control" style={{ display: "flex", alignItems: "center", gap: "12px" }}>
							<code style={{ fontFamily: "ui-monospace, Menlo, monospace", fontSize: "22px", fontWeight: 700, letterSpacing: "4px", color: status?.code ? "var(--accent)" : "var(--text-tertiary)" }}>
								{status?.code ?? "——————"}
							</code>
							<button
								type="button"
								className="button secondary"
								disabled={busy}
								onClick={() =>
									void run(async () => {
										await desktopApi.lanBeginPairing();
										flash("已生成配对码，同时开启了总开关（重启后生效）");
									}, "生成失败")
								}
							>
								<span>生成配对码</span>
							</button>
						</div>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>监听端口 (Port)</strong>
							<span>局域网 WebSocket 端口，默认 8765</span>
						</div>
						<div className="setting-item-control">
							<span style={{ color: "var(--text-secondary)", fontFamily: "ui-monospace, monospace" }}>
								{status?.port ?? 8765}
							</span>
						</div>
					</div>

					<div className="setting-item-row">
						<div className="setting-item-meta">
							<strong>已配对设备 (Paired devices)</strong>
							<span>撤销后所有手机需重新配对才能连接</span>
						</div>
						<div className="setting-item-control" style={{ display: "flex", alignItems: "center", gap: "12px" }}>
							<span style={{ color: "var(--text-secondary)" }}>{status?.pairedDevices ?? 0}</span>
							<button
								type="button"
								className="button secondary"
								disabled={busy || !status?.pairedDevices}
								onClick={() =>
									void run(async () => {
										await desktopApi.lanRevokeDevices();
										flash("已撤销全部已配对设备");
									}, "撤销失败")
								}
							>
								<span>撤销全部</span>
							</button>
						</div>
					</div>

					<div style={{ display: "flex", gap: "8px", alignItems: "flex-start", marginTop: "4px", color: "var(--text-tertiary)", fontSize: "12px", lineHeight: 1.5 }}>
						<Shield size={14} style={{ flexShrink: 0, marginTop: "1px" }} />
						<span>
							手机发一条消息 = 在本机执行代码，因此需要配对码 + 设备令牌 + 总开关（默认关闭）。局域网内 ws:// 为明文，仅建议同一 WiFi 自用。
						</span>
					</div>
					<div style={{ marginTop: "8px", color: "var(--text-secondary)", fontSize: "12px", lineHeight: 1.5 }}>
						手机审批页（iPhone Safari 可直接打开并“添加到主屏幕”）：
						<code style={{ marginLeft: 6 }}>{`http://<本机局域网 IP>:${status?.port ?? 8765}/approvals`}</code>
					</div>
				</div>
			</section>

			<section className="settings-section-card" aria-label="Tailscale 远程访问">
				<div className="settings-section-card-header">
					<div className="settings-section-card-header-left">
						<div className="settings-section-card-icon">
							<Globe size={18} />
						</div>
						<div className="settings-section-card-title">
							<h3>Tailscale 远程访问</h3>
							<span>把上面的服务暴露到你自己的 tailnet，任何网络下手机都能访问（HTTPS）</span>
						</div>
					</div>
				</div>
				<div className="settings-section-card-body">
					{tailscale?.running ? (
						<>
							<div className="setting-item-row">
								<div className="setting-item-meta">
									<strong>状态</strong>
									<span>节点运行中{tailscale.hostname ? ` · ${tailscale.hostname}` : ""}{tailscale.ip ? ` · ${tailscale.ip}` : ""}</span>
								</div>
								<div className="setting-item-control">
									<button
										type="button"
										className="button secondary"
										disabled={tailscaleBusy}
										onClick={() =>
											void (async () => {
												setTailscaleBusy(true);
												try {
													await desktopApi.tailscaleStop();
													await loadTailscale();
													setTailscaleToast("已停止 Tailscale 节点");
												} catch (err) {
													setTailscaleToast(`停止失败：${err instanceof Error ? err.message : String(err)}`);
												} finally {
													setTailscaleBusy(false);
												}
											})()
										}
									>
										停止
									</button>
								</div>
							</div>
							<div className="setting-item-row">
								<div className="setting-item-meta">
									<strong>访问地址</strong>
									<span>手机（同 tailnet，装 Tailscale 并登录同账号）用 Safari 打开，添加到主屏幕</span>
								</div>
								<div className="setting-item-control">
									<code style={{ fontFamily: "ui-monospace, Menlo, monospace", fontSize: 12, color: "var(--accent)" }}>
										{tailscale.url ?? (tailscale.ip ? `https://${tailscale.ip}:${status?.port ?? 8765}` : "等待 Tailscale 分配地址…")}
									</code>
								</div>
							</div>
						</>
					) : (
						<div className="setting-item-row">
							<div className="setting-item-meta">
								<strong>未运行</strong>
								<span>
									{tailscale?.authUrl
										? "需要登录 Tailscale 账号：点击下面的授权链接，在新窗口完成登录后回到这里"
										: tailscale?.error
											? `上次启动失败：${tailscale.error}`
											: "启动一个内嵌的 Tailscale 节点（tsnet），使用你自己的 Tailscale 账号登录"}
								</span>
							</div>
							<div className="setting-item-control">
								{tailscale?.authUrl ? (
									<>
										<button
											type="button"
											className="button primary"
											onClick={() => { void desktopApi.openExternalUrl(tailscale.authUrl!).catch(() => window.open(tailscale.authUrl!, "_blank")); setTailscaleToast("授权完成后自动检测状态"); }}
										>
											打开授权页面
										</button>
										<button
											type="button"
											className="button secondary"
											disabled={tailscaleBusy}
											onClick={() =>
												void (async () => {
													setTailscaleBusy(true);
													try {
														await loadTailscale();
													} finally {
														setTailscaleBusy(false);
													}
												})()
											}
										>
											检查状态
										</button>
									</>
								) : (
									<button
										type="button"
										className="button primary"
										disabled={tailscaleBusy}
										onClick={() =>
											void (async () => {
												setTailscaleBusy(true);
												setTailscaleToast(null);
												try {
													await desktopApi.tailscaleStart("aetheros", status?.port ?? 8765);
													await loadTailscale();
													setTailscaleToast("节点已启动；如需登录，点击授权链接完成 Tailscale 登录");
												} catch (err) {
													setTailscaleToast(`启动失败：${err instanceof Error ? err.message : String(err)}`);
												} finally {
													setTailscaleBusy(false);
												}
											})()
										}
									>
										连接 Tailscale
									</button>
								)}
							</div>
						</div>
					)}
					{tailscaleToast && (
						<div style={{ marginTop: 6, fontSize: 12, color: "var(--accent)" }}>{tailscaleToast}</div>
					)}
					<div style={{ display: "flex", gap: "8px", alignItems: "flex-start", marginTop: 4, color: "var(--text-tertiary)", fontSize: "12px", lineHeight: 1.5 }}>
						<Globe size={14} style={{ flexShrink: 0, marginTop: 1 }} />
						<span>
							首次连接会打开 Tailscale 登录页并生成一个名为 aetheros 的节点；手机需安装 Tailscale App 并登录同一账号。访问走 HTTPS（证书由 Tailscale 签发），配对码/设备令牌仍然生效。
						</span>
					</div>
				</div>
			</section>
		</div>
	);
};
