import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HomeDigest } from "../../../types";
import { HomeDigestCard } from "./home-digest-card";

const noop = () => undefined;

function render(digest: HomeDigest | null, extra?: { loading?: boolean; error?: string }) {
	return renderToStaticMarkup(
		<HomeDigestCard
			digest={digest}
			loading={extra?.loading ?? false}
			error={extra?.error}
			onRefresh={noop}
			onOpenUrl={noop}
			onComposePrompt={noop}
		/>,
	);
}

const digest: HomeDigest = {
	items: [
		{
			id: "mail:gmail:1",
			kind: "mail",
			source: "gmail",
			title: "设备登录提醒",
			from: "Notion",
			at: new Date(Date.now() - 5 * 60_000).toISOString(),
			unread: true,
		},
		{
			id: "github:2",
			kind: "github",
			source: "GitHub",
			title: "Review requested",
			from: "huaan/aetheros",
			url: "https://github.com/notifications",
			at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
			unread: false,
		},
	],
	counts: { mail: 1, github: 1, calendar: 0 },
	unreadCount: 1,
	fetchedAt: new Date().toISOString(),
	errors: {},
};

describe("home digest card", () => {
	it("renders messages with unread count, source and relative time", () => {
		const html = render(digest);
		expect(html).toContain("消息");
		expect(html).toContain("设备登录提醒");
		expect(html).toContain("Review requested");
		expect(html).toContain("1</span>");
		expect(html).toContain("邮件 · Notion · 5 分钟前");
		expect(html).toContain("GitHub · huaan/aetheros · 3 小时前");
	});

	it("explains what is missing while empty", () => {
		const html = render(null, { loading: true });
		expect(html).toContain("正在拉取邮件、GitHub 通知与日程");
		const idle = render(null);
		expect(idle).toContain("暂无新消息");
	});

	it("surfaces a hard failure instead of an empty promise", () => {
		const html = render(null, { error: "AetherOS 未运行" });
		expect(html).toContain("消息暂不可用：AetherOS 未运行");
		expect(html).toContain("重试");
	});

	it("warns about partial source failures but still shows what arrived", () => {
		const html = render({ ...digest, errors: { 日程: "HTTP 401" } });
		expect(html).toContain("设备登录提醒");
		expect(html).toContain("部分来源未取到：日程");
	});
});
