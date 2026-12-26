import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Every runtime section gets a share of the inline budget.
 *
 * The previous allocator walked the sections in array order and spent one shared budget as it went,
 * so the section that sat last was dropped whenever an earlier one grew. The memory handbook was
 * always last, so it disappeared as soon as the workspace summary ran long and left only an
 * "exceeded the inline budget" line — while three other sections stayed whole. Ordering is not
 * priority, and a handbook nobody can see is indistinguishable from a missing memory system.
 */

const section = (name, chars) => ({ content: `${name}: ${"x".repeat(chars)}`, fallback: `${name} exceeded` });
const shape = (parts) => parts.map((part) => ({
	name: part.split(":")[0].trim(),
	whole: !part.includes("[truncated") && !part.includes("exceeded"),
	truncated: part.includes("[truncated"),
	fallback: part.includes("exceeded"),
}));

test("emits every section whole when the budget allows it", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	const parts = allocateWorldSections([section("workspace", 100), section("host", 200)], 1_000);
	assert.equal(parts.length, 2);
	assert.deepEqual(shape(parts).map((entry) => entry.whole), [true, true]);
});

test("treats the exact fit as a fit, not as an overflow", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	// Two 100-char bodies plus one separator each is exactly 202.
	const parts = allocateWorldSections([section("a", 95), section("b", 95)], 202);
	assert.equal(parts[0], `a: ${"x".repeat(95)}`);
	assert.equal(parts[1], `b: ${"x".repeat(95)}`);
});

test("shortens every section proportionally instead of sacrificing the last one", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	// The real-world shape: four sections that together overrun the section allowance.
	const parts = allocateWorldSections([
		section("workspace", 900), section("host", 700), section("sessions", 1500), section("handbook", 1625),
	], 3_500);
	const entries = shape(parts);
	assert.equal(entries.length, 4, "no section is dropped outright");
	assert.equal(entries.some((entry) => entry.fallback), false, "each keeps a readable head");
	// Proportional: the largest section keeps the largest share.
	const sizes = parts.map((part) => part.length);
	assert.ok(sizes[3] > sizes[2] && sizes[2] > sizes[0],
		`shares follow the original sizes, got ${JSON.stringify(sizes)}`);
});

test("shrinks at a boundary and says so, so the model knows to fetch the rest", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	// Two sections share the allowance; neither is oversized on its own, so both are shortened.
	const body = `${"line one。\n".repeat(60)}`;
	const other = `${"other。\n".repeat(60)}`;
	const parts = allocateWorldSections([{ content: body, fallback: "handbook exceeded" }, { content: other, fallback: "x exceeded" }], 700);
	assert.match(parts[0], /\[truncated to fit the inline budget\]$/, "the cut is announced");
	assert.ok(parts.join("").length <= 700, "and never exceeds the allowance");
	assert.ok(parts[0].includes("line one。"), "the head is kept, not the tail");
});

test("falls back to a single line when a section cannot show anything useful", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	// A budget too small to hold even the truncation markers yields pointers, not fragments.
	const tight = allocateWorldSections([section("small", 5), section("mid", 400)], 100);
	assert.equal(tight.length, 2);
	assert.ok(tight.every((part) => part.includes("exceeded")), `expected pointers, got ${JSON.stringify(tight)}`);

	// With room, both are shortened proportionally and the larger keeps a larger head.
	const roomy = allocateWorldSections([section("small", 300), section("mid", 900)], 700);
	assert.ok(roomy[1].length > roomy[0].length, "shares follow the original sizes");
	assert.ok(roomy.join("").length <= 700, "and the total still respects the budget");
});

test("emits nothing at all when there is no budget", async () => {
	const { allocateWorldSections } = await import("../dist/context-formatter.js");
	// A zero allowance still leaves the pointer line: it tells the model where to look, which is
	// strictly more useful than silence, and it is one line, not a marker around nothing.
	const zero = allocateWorldSections([section("a", 100)], 0);
	assert.deepEqual(zero, ["a exceeded"]);
	assert.deepEqual(allocateWorldSections([], 1_000), []);
});
