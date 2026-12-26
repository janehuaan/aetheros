import { type ReactNode, useEffect, useRef, useState } from "react";

/**
 * Defer old messages until they approach the viewport, retaining visited widget state.
 *
 * A placeholder is unavoidable while a row has never been rendered — its real height is unknown
 * until it is. What is avoidable is *repeated* jumps: `content-visibility: auto` re-applies the
 * skip on every scroll in and out, so the height flips between the intrinsic placeholder and the
 * real value each time, and a viewport pinned to the bottom visibly bounces. Once a row has been
 * rendered, it stays rendered, so it costs nothing on the way back and the height never changes
 * again.
 */
export function DeferredMessage({ eager, children }: { eager: boolean; children: () => ReactNode }) {
	const element = useRef<HTMLDivElement>(null);
	const [visited, setVisited] = useState(eager || typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (visited || eager || !element.current) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) {
				setVisited(true);
				observer.disconnect();
			}
		}, { rootMargin: "1200px 0px" });
		observer.observe(element.current);
		return () => observer.disconnect();
	}, [eager, visited]);
	const rendered = visited || eager;
	// The intrinsic size only matters before the first render; afterwards it is the real content
	// that gives the element its height, and any retained placeholder would fight it.
	return (
		<div ref={element} style={rendered ? undefined : {
			contentVisibility: "auto",
			containIntrinsicSize: "auto 240px",
			minHeight: 240,
		}}>
			{rendered ? children() : null}
		</div>
	);
}
