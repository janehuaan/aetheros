/**
 * Decorative spinner verbs, adapted from the 187 Claude Code spinner verbs
 * (community snapshot). They say nothing about real model state; each turn
 * stage draws from its own pool so the label stays thematically close.
 *
 * Pool counts: connecting 8, thinking 31, tool 40, search 18, responding 21,
 * review 5, waiting 16, retry 19, compacting 7, finishing 8, celebrating 14 = 187.
 */
export type SpinnerVerbState =
	| "connecting" | "thinking" | "tool" | "search" | "responding" | "review"
	| "waiting" | "retry" | "compacting" | "finishing" | "celebrating";

export const SPINNER_VERBS: Record<SpinnerVerbState, readonly string[]> = {
	connecting: ["Beaming", "Bootstrapping", "Channeling", "Channelling", "Hyperspacing", "Quantumizing", "Warping", "Orbiting"],
	thinking: ["Architecting", "Calculating", "Cerebrating", "Choreographing", "Clauding", "Cogitating", "Combobulating", "Computing", "Considering", "Contemplating", "Deliberating", "Determining", "Elucidating", "Envisioning", "Hatching", "Ideating", "Imagining", "Improvising", "Incubating", "Inferring", "Mulling", "Musing", "Mustering", "Orchestrating", "Philosophising", "Pondering", "Puzzling", "Ruminating", "Thinking", "Whatchamacalliting", "Hashing"],
	tool: ["Actioning", "Actualizing", "Baking", "Blanching", "Brewing", "Caramelizing", "Catapulting", "Churning", "Concocting", "Cooking", "Crunching", "Cultivating", "Doing", "Fermenting", "Flambéing", "Forging", "Germinating", "Gitifying", "Infusing", "Ionizing", "Julienning", "Kneading", "Leavening", "Marinating", "Nucleating", "Percolating", "Photosynthesizing", "Pollinating", "Prestidigitating", "Processing", "Propagating", "Sautéing", "Schlepping", "Seasoning", "Simmering", "Stewing", "Tempering", "Tinkering", "Whisking", "Working"],
	search: ["Burrowing", "Gallivanting", "Galloping", "Herding", "Meandering", "Moseying", "Nesting", "Perambulating", "Pouncing", "Roosting", "Scampering", "Scurrying", "Skedaddling", "Slithering", "Spelunking", "Waddling", "Wandering", "Wrangling"],
	responding: ["Bloviating", "Composing", "Crafting", "Creating", "Embellishing", "Enchanting", "Forming", "Generating", "Gesticulating", "Harmonizing", "Manifesting", "Metamorphosing", "Newspapering", "Pontificating", "Sketching", "Sprouting", "Swooping", "Symbioting", "Synthesizing", "Transfiguring", "Transmuting"],
	review: ["Deciphering", "Perusing", "Proofing", "Reticulating", "Unravelling"],
	waiting: ["Billowing", "Cascading", "Ebbing", "Flowing", "Fluttering", "Gusting", "Levitating", "Nebulizing", "Osmosing", "Spinning", "Swirling", "Thundering", "Twisting", "Undulating", "Whirlpooling", "Whirring"],
	retry: ["Befuddling", "Boondoggling", "Bunning", "Canoodling", "Dilly-dallying", "Discombobulating", "Doodling", "Fiddle-faddling", "Finagling", "Flibbertigibbeting", "Flummoxing", "Lollygagging", "Noodling", "Puttering", "Recombobulating", "Shenaniganing", "Tomfoolering", "Topsy-turvying", "Wibbling"],
	compacting: ["Coalescing", "Crystallizing", "Evaporating", "Misting", "Precipitating", "Sublimating", "Unfurling"],
	finishing: ["Accomplishing", "Drizzling", "Effecting", "Frosting", "Garnishing", "Smooshing", "Zesting", "Zigzagging"],
	celebrating: ["Beboppin’", "Boogieing", "Booping", "Frolicking", "Grooving", "Honking", "Hullaballooing", "Jitterbugging", "Moonwalking", "Razzle-dazzling", "Razzmatazzing", "Shimmying", "Sock-hopping", "Vibing"],
};

const bags = new Map<SpinnerVerbState, string[]>();
const lastPicked = new Map<SpinnerVerbState, string>();

function shuffled<T>(items: readonly T[]): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i -= 1) {
		const j = Math.floor(Math.random() * (i + 1));
		[copy[i], copy[j]] = [copy[j]!, copy[i]!];
	}
	return copy;
}

/** Draw without immediate repetition: one shuffled bag per pool, refilled when empty. */
export function pickSpinnerVerb(state: SpinnerVerbState): string {
	let bag = bags.get(state);
	if (!bag || bag.length === 0) {
		bag = shuffled(SPINNER_VERBS[state]);
		const last = lastPicked.get(state);
		if (last && bag.length > 1 && bag[bag.length - 1] === last) {
			[bag[0], bag[bag.length - 1]] = [bag[bag.length - 1]!, bag[0]!];
		}
		bags.set(state, bag);
	}
	const verb = bag.pop()!;
	lastPicked.set(state, verb);
	return verb;
}

/** Label text in the same shape the previous Chinese labels used. */
export function spinnerLabel(state: SpinnerVerbState): string {
	return `${pickSpinnerVerb(state)}…`;
}

/** Test hook: forget rotation state. */
export function resetSpinnerBags(): void {
	bags.clear();
	lastPicked.clear();
}
