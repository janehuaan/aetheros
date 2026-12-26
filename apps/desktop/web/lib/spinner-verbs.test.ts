import { describe, expect, it } from "vitest";

import { pickSpinnerVerb, resetSpinnerBags, SPINNER_VERBS, spinnerLabel, type SpinnerVerbState } from "./spinner-verbs";

const STATES = Object.keys(SPINNER_VERBS) as SpinnerVerbState[];

describe("spinner verbs", () => {
	it("covers the 187-word source list exactly once", () => {
		const all = STATES.flatMap((state) => SPINNER_VERBS[state]);
		expect(all).toHaveLength(187);
		expect(new Set(all).size).toBe(187);
	});

	it("draws only words from the requested pool", () => {
		resetSpinnerBags();
		for (const state of STATES) {
			const pool = new Set(SPINNER_VERBS[state]);
			for (let i = 0; i < 40; i += 1) expect(pool.has(pickSpinnerVerb(state))).toBe(true);
		}
	});

	it("never repeats a word twice in a row", () => {
		resetSpinnerBags();
		for (const state of STATES) {
			let previous = "";
			for (let i = 0; i < 300; i += 1) {
				const word = pickSpinnerVerb(state);
				expect(word).not.toBe(previous);
				previous = word;
			}
		}
	});

	it("uses the whole pool before refilling the bag", () => {
		resetSpinnerBags();
		for (const state of STATES) {
			const pool = SPINNER_VERBS[state];
			const drawn = new Set(Array.from({ length: pool.length }, () => pickSpinnerVerb(state)));
			expect(drawn.size).toBe(pool.length);
		}
	});

	it("formats labels with an ellipsis", () => {
		resetSpinnerBags();
		expect(spinnerLabel("thinking")).toMatch(/…$/);
	});
});
