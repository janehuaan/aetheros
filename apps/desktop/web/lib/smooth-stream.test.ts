import { describe, expect, it } from "vitest";
import { isSafeRevealOffset, nextRevealOffset, nextStreamingTextOffset } from "./smooth-stream";

describe("nextStreamingTextOffset", () => {
	it("reveals small backlogs gently", () => {
		expect(nextStreamingTextOffset(0, "small reply", 32)).toBe(3);
	});

	it("accelerates as the undisplayed backlog grows", () => {
		const medium = nextStreamingTextOffset(0, "x".repeat(100), 32);
		const large = nextStreamingTextOffset(0, "x".repeat(600), 32);
		const huge = nextStreamingTextOffset(0, "x".repeat(10_000), 32);
		expect(medium).toBeGreaterThan(3);
		expect(large).toBeGreaterThan(medium);
		// Catch-up is deliberately bounded to 96 chars per frame so long messages
		// reveal steadily instead of lurching forward; see smooth-stream.ts.
		expect(huge).toBe(96);
		expect(huge).toBeGreaterThan(large);
	});

	it("finishes without advancing past the target", () => {
		expect(nextStreamingTextOffset(9, "0123456789", 32)).toBe(10);
		expect(nextStreamingTextOffset(10, "0123456789", 32)).toBe(10);
	});

	it("does not split surrogate pairs", () => {
		const target = `12😀rest`;
		expect(nextStreamingTextOffset(0, target, 32)).toBe(4);
		expect(target.slice(0, nextStreamingTextOffset(0, target, 32))).toBe("12😀");
	});
});

describe("nextRevealOffset", () => {
	it("reveals everything that arrived, with no artificial pacing", () => {
		// The typewriter cap is gone: text is not withheld so that it can be dripped out later.
		expect(nextRevealOffset(0, "small reply")).toBe("small reply".length);
		expect(nextRevealOffset(0, "x".repeat(10_000))).toBe(10_000);
	});

	it("finishes without advancing past the target", () => {
		expect(nextRevealOffset(5, "12345")).toBe(5);
		expect(nextRevealOffset(9, "123456789")).toBe(9);
	});

	it("never exposes half of a surrogate pair", () => {
		const target = "12😀rest";
		const offset = nextRevealOffset(0, target);
		expect(offset).toBe(target.length);
		expect(isSafeRevealOffset(target.length, target)).toBe(true);
		// A boundary that would split the emoji is not safe.
		expect(isSafeRevealOffset(3, target)).toBe(false);
		expect(isSafeRevealOffset(4, target)).toBe(true);
	});
});
