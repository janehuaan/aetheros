const STREAM_SPEED_SLOW = 90;
const STREAM_SPEED_MEDIUM = 240;
const STREAM_SPEED_FAST = 720;
const STREAM_SPEED_CATCH_UP = 1_800;

/** Returns the next UTF-16 offset for an adaptive streaming-text reveal. */
export function nextStreamingTextOffset(currentOffset: number, target: string, elapsedMs: number): number {
	if (currentOffset >= target.length) return target.length;

	const remaining = target.length - currentOffset;
	const charactersPerSecond =
		remaining <= 24
			? STREAM_SPEED_SLOW
			: remaining <= 120
				? STREAM_SPEED_MEDIUM
				: remaining <= 480
					? STREAM_SPEED_FAST
					: STREAM_SPEED_CATCH_UP;
	const timedStep = Math.ceil((charactersPerSecond * Math.min(Math.max(elapsedMs, 16), 50)) / 1_000);
	// Catch-up is bounded: an unbounded 8% step dumped hundreds of characters in a
	// single frame on long messages, which reads as the text lurching forward.
	const backlogStep = remaining > 480 ? Math.min(Math.ceil(remaining * 0.08), 96) : 0;
	const step = Math.max(1, timedStep, backlogStep);
	let nextOffset = Math.min(target.length, currentOffset + step);

	// Never expose half of a surrogate pair while slicing incremental text.
	if (
		nextOffset < target.length &&
		isHighSurrogate(target.charCodeAt(nextOffset - 1)) &&
		isLowSurrogate(target.charCodeAt(nextOffset))
	) {
		nextOffset += 1;
	}
	return nextOffset;
}

/**
 * How much text to show this frame.
 *
 * Text is revealed at the model's own pace. The earlier implementation re-sliced toward the target
 * on every animation frame at display refresh rate (60/120Hz) and capped the reveal at a few hundred
 * characters per second. That delay and that cap are what made the output look like a typewriter
 * rather than a model: the text arrived faster than it was allowed to appear, and the remainder was
 * then spread over fractional-per-frame slices that reflowed the paragraph dozens of times a second.
 *
 * Nothing is withheld now. The only remaining job is to keep a burst that arrived in one tick from
 * causing a separate reflow per chunk: within a frame the caller hands over the whole string, and a
 * frame is the smallest interval a screen can show anyway.
 */
export function nextRevealOffset(currentOffset: number, target: string): number {
	if (currentOffset >= target.length) return target.length;
	let nextOffset = target.length;
	// Never expose half of a surrogate pair when the slice falls inside one.
	if (nextOffset > 0 && nextOffset < target.length
		&& isHighSurrogate(target.charCodeAt(nextOffset - 1))
		&& isLowSurrogate(target.charCodeAt(nextOffset))) {
		nextOffset -= 1;
	}
	return nextOffset;
}

/** Would showing this much text expose half of a surrogate pair? */
export function isSafeRevealOffset(offset: number, target: string): boolean {
	if (offset <= 0 || offset >= target.length) return true;
	return !(isHighSurrogate(target.charCodeAt(offset - 1)) && isLowSurrogate(target.charCodeAt(offset)));
}

function isHighSurrogate(value: number): boolean {
	return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
	return value >= 0xdc00 && value <= 0xdfff;
}
