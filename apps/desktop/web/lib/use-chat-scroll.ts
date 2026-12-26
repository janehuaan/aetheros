import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type WheelEvent } from "react";
import {
	BOTTOM_THRESHOLD,
	decideFollow,
	distanceFromBottom,
	isContentDrivenScroll,
} from "./chat-scroll-policy";

/**
 * One scroll owner for the message viewport, including streamed text and late media.
 *
 * The follow decision lives in `chat-scroll-policy` as pure functions so it
 * can be tested without a DOM: the subtle part — a clamped `scrollTop` after a
 * block is removed must not read as "the user scrolled up" — is exactly the
 * part that no screenshot will ever catch.
 */
export function useChatScroll<T extends HTMLElement>(scope: string | undefined) {
	const scrollRef = useRef<T>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const following = useRef(true);
	/** The content height at the last scroll, to spot a clamp caused by the
	 *  content changing rather than by the user scrolling. */
	const lastMetrics = useRef<{ scrollHeight: number } | undefined>(undefined);
	const [showScrollToBottom, setShowScrollToBottom] = useState(false);

	/** Distance from the bottom of the content, in px. */
	const distance = useCallback(() => {
		const viewport = scrollRef.current;
		if (!viewport) return 0;
		return distanceFromBottom(viewport);
	}, []);

	/**
 * Keep the viewport pinned to the bottom while `following` is on.
 *
 * Writes are coalesced into one per animation frame. Streamed text grows the content many times
 * per second, and writing `scrollTop` on every grow makes the thread judder: the browser paints
 * a frame mid-append, then gets yanked down again. One write per frame keeps the pin smooth and
 * is indistinguishable from per-token pinning to the eye.
 */
	const pinFrame = useRef<number | undefined>(undefined);
	const stickToBottom = useCallback(() => {
		const viewport = scrollRef.current;
		if (!viewport || !following.current) return;
		if (pinFrame.current !== undefined) return;
		pinFrame.current = requestAnimationFrame(() => {
			pinFrame.current = undefined;
			const target = scrollRef.current;
			if (!target || !following.current) return;
			target.scrollTop = target.scrollHeight;
		});
	}, []);

	useLayoutEffect(() => {
		const viewport = scrollRef.current;
		const content = contentRef.current;
		if (!viewport || !content) return;
		following.current = true;
		setShowScrollToBottom(false);
		viewport.scrollTop = viewport.scrollHeight;
		let frame: number | undefined;
		const observer = new ResizeObserver(() => {
			if (frame !== undefined) return;
			frame = requestAnimationFrame(() => {
				frame = undefined;
				// Record the new content height before re-pinning: the scroll
				// event that a clamp fires afterwards is then recognised as
				// content-driven instead of as the user scrolling away.
				lastMetrics.current = { scrollHeight: viewport.scrollHeight };
				if (following.current) {
					viewport.scrollTop = viewport.scrollHeight;
					return;
				}
				setShowScrollToBottom(distance() > BOTTOM_THRESHOLD);
			});
		});
		observer.observe(content);
		observer.observe(viewport);
		return () => {
			observer.disconnect();
			if (frame !== undefined) cancelAnimationFrame(frame);
			// A pending pin must not run against a viewport that is going away.
			if (pinFrame.current !== undefined) {
				cancelAnimationFrame(pinFrame.current);
				pinFrame.current = undefined;
			}
		};
	}, [scope, distance]);

	const onScroll = useCallback(() => {
		const viewport = scrollRef.current;
		if (!viewport) return;
		// A scroll the user did not ask for: the content shrank and the browser
		// clamped the offset. It must not stop the follow.
		if (isContentDrivenScroll(lastMetrics.current, viewport)) {
			lastMetrics.current = { scrollHeight: viewport.scrollHeight };
			if (following.current) {
				viewport.scrollTop = viewport.scrollHeight;
				return;
			}
			setShowScrollToBottom(distance() > BOTTOM_THRESHOLD);
			return;
		}
		lastMetrics.current = { scrollHeight: viewport.scrollHeight };
		const decision = decideFollow(following.current, viewport);
		if (decision === "follow") {
			following.current = true;
			setShowScrollToBottom(false);
			return;
		}
		if (decision === "stop") {
			// The user moved away from the bottom: stop following so incoming
			// content no longer pushes the viewport.
			following.current = false;
			setShowScrollToBottom(true);
			return;
		}
		setShowScrollToBottom(distance() > BOTTOM_THRESHOLD);
	}, [distance]);

	const onWheel = useCallback((event: WheelEvent<T>) => {
		// Wheel intent is authoritative: an upward wheel means "let me read".
		if (event.deltaY < 0) {
			following.current = false;
			setShowScrollToBottom(true);
		}
	}, []);

	const onKeyDown = useCallback((event: KeyboardEvent<T>) => {
		if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) {
			following.current = false;
			setShowScrollToBottom(true);
		}
	}, []);

	const scrollToBottom = useCallback(() => {
		following.current = true;
		setShowScrollToBottom(false);
		const viewport = scrollRef.current;
		if (!viewport) return;
		viewport.scrollTo({ top: viewport.scrollHeight, behavior: "instant" });
	}, []);

	return { scrollRef, contentRef, showScrollToBottom, onScroll, onWheel, onKeyDown, scrollToBottom, stickToBottom };
}
