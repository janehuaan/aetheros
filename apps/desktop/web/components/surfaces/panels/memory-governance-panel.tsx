import { useState, useRef, useEffect } from "react";
import { desktopApi } from "../../../api";
import type { AgentInstance } from "../../../types";

type Entry = Awaited<ReturnType<typeof desktopApi.memoryGovernance>>[number];
type Revision = Awaited<ReturnType<typeof desktopApi.memoryRevisionHistory>>[number];

export function MemoryGovernancePanel({ workspace }: { workspace: string }) {
	const [entries, setEntries] = useState<Entry[]>([]);
	const [sessions, setSessions] = useState<AgentInstance[]>([]);
	const [selected, setSelected] = useState("");
	const [owner, setOwner] = useState("");
	const [visibility, setVisibility] = useState("shared");
	const [allowed, setAllowed] = useState<string[]>([]);
	const [history, setHistory] = useState<Revision[]>([]);
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const [candidates, setCandidates] = useState<Awaited<ReturnType<typeof desktopApi.listSuperagentEvaluations>>["evaluations"]>([]);
	const selectionVersion = useRef(0);
	useEffect(() => { selectionVersion.current++; setSelected(""); setEntries([]); setHistory([]); void load(); }, [workspace]);
	async function load() {
		setBusy(true);
		try {
			const [records, snapshot, evaluations] = await Promise.all([desktopApi.memoryGovernance(workspace), desktopApi.getSnapshot({ includeStopped: true }), desktopApi.listSuperagentEvaluations().catch(() => ({ evaluations: [] }))]);
			setEntries(records);
			setSessions(snapshot.instances);
			setCandidates(evaluations.evaluations.filter((entry) => entry.state === "inferred"));
		} catch (error) { setNotice(String(error)); }
		finally { setBusy(false); }
	}
	async function select(id: string) {
		const version=++selectionVersion.current;
		const entry = entries.find(item => item.id === id);
		setSelected(id);
		setOwner(entry?.ownerAgent ?? "");
		setVisibility(entry?.visibility ?? "shared");
		setAllowed(entry?.agents ?? []);
		setHistory([]);
		if (id) {
			try { const revisions=await desktopApi.memoryRevisionHistory(id,workspace); if(version===selectionVersion.current) setHistory(revisions); }
			catch(error) { setNotice(String(error)); }
		}
	}
	async function restore(revisionId: string) {
		const entry=entries.find(item=>item.id===selected);
		if(!entry) return;
		setBusy(true);
		try {
			await desktopApi.restoreMemoryRevision(entry.id,revisionId,workspace,entry.version);
			await load();
			await select(entry.id);
			setNotice("已恢复历史内容，恢复前的内容也已留存。");
		} catch(error) { setNotice(String(error)); }
		finally { setBusy(false); }
	}
	async function save() {
		setBusy(true);
		try {
			await desktopApi.setMemoryAccess(selected,owner,visibility,allowed);
			setNotice("访问规则已保存，下次记忆检索立即生效。");
			await load();
		} catch(error) { setNotice(String(error)); }
		finally { setBusy(false); }
	}
	return <section className="settings-section-card" style={{ margin: "16px 24px", padding: 20 }}>
		<h3>版本与访问管理</h3>
		<p>日常使用无需设置。这里可以恢复历史内容，或为个别记忆限制可访问的会话。</p>
		{candidates.length > 0 && (
			<div style={{ border: "1px solid var(--border, #e2e8f0)", borderRadius: 10, padding: 14 }}>
				<h4 style={{ margin: "0 0 6px" }}>待核验的候选任务（{candidates.length}）</h4>
				<p className="muted small">系统怀疑这些内容是可执行的任务，但还没有确认来源可信。核验通过后才会创建工单。</p>
				{candidates.map((entry) => (
					<div key={entry.id} style={{ borderTop: "1px solid var(--border, #e2e8f0)", padding: "10px 0", display: "grid", gap: 6 }}>
						<strong>{entry.title ?? "(无标题候选)"}</strong>
						<p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{entry.text ?? "(无正文)"}</p>
						<small>来源：{entry.source} · 线程：{entry.threadId}</small>
						{entry.verification && (
							<small>
								核验：{entry.verification.actorVerified ? "✅" : "❌"} 来源可信 · {entry.verification.threadOwned ? "✅" : "❌"} 线程归属 · {entry.verification.noSelfAssertedInstructions ? "✅" : "❌"} 无自称指令
							</small>
						)}
						<div style={{ display: "flex", gap: 8 }}>
							<button type="button" className="button" disabled={busy} onClick={async () => {
								setBusy(true);
								try {
									await desktopApi.promoteSuperagentEvaluation(entry.id);
									setNotice("候选已核验通过并创建工单。");
									await load();
								} catch (error) { setNotice(String(error)); }
								finally { setBusy(false); }
							}}>核验通过，创建工单</button>
							<button type="button" className="button secondary" disabled={busy} onClick={async () => {
								setBusy(true);
								try {
									await desktopApi.reviewSuperagentEvaluation(entry.id, true);
									setNotice("已忽略该候选。");
									await load();
								} catch (error) { setNotice(String(error)); }
								finally { setBusy(false); }
							}}>忽略</button>
						</div>
					</div>
				))}
			</div>
		)}
		<div className="settings-section-card-body" style={{ display: "grid", gap: 16 }}>
			<label>记忆<select value={selected} disabled={busy} onChange={event=>void select(event.target.value)}>
				<option value="">选择一条记忆</option>
				{entries.map(entry=><option key={entry.id} value={entry.id}>{entry.type} · {entry.key} · {entry.revisions} 个历史版本</option>)}
			</select></label>
			{selected && <>
				<details><summary>高级：限制共享范围</summary><p>仅在需要隔离会话记忆时设置所属会话和访问范围。</p><label>所属 Agent 会话<select value={owner} onChange={event=>setOwner(event.target.value)}><option value="">请选择</option>{sessions.map(session=><option key={session.id} value={session.id}>{session.label ?? session.id}</option>)}</select></label>
				<label>访问范围<select value={visibility} onChange={event=>setVisibility(event.target.value)}><option value="private">仅所属会话</option><option value="shared">按记忆原有范围共享</option><option value="restricted">指定会话可用</option></select></label>
				{visibility === "restricted" && <label>允许访问的会话<select multiple value={allowed} onChange={event=>setAllowed(Array.from(event.target.selectedOptions,option=>option.value))}>{sessions.map(session=><option key={session.id} value={session.id}>{session.label ?? session.id}</option>)}</select></label>}
				<button type="button" className="button" disabled={busy||!owner} onClick={()=>void save()}>保存访问规则</button></details>
				{history.length === 0 && <p>这条记忆暂无历史版本。</p>}
				{history.map(revision=><details key={revision.id}><summary>版本 {revision.revisionNumber} · {revision.recordedAt} · {revision.attributionType}/{revision.attributionScope}</summary><pre style={{whiteSpace:"pre-wrap"}}>{revision.value}{revision.body ? `\n${revision.body}` : ""}</pre>{revision.attributionScopeId && <small>范围：{revision.attributionScopeId}</small>}<pre style={{whiteSpace:"pre-wrap",color:"var(--text-secondary)"}}>证据：{revision.evidenceJson}</pre><button type="button" className="button" disabled={busy} onClick={()=>void restore(revision.id)}>恢复此版本</button></details>)}
			</>}
			{notice && <p role="status">{notice}</p>}
		</div>
	</section>;
}
