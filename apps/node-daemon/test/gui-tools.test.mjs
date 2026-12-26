import assert from "node:assert/strict";
import { describe, it } from "vitest";

const { buildClickScript, buildKeyScript, buildKeystrokeScript, buildOsascriptArgs, buildScreencaptureArgs, buildScreenScaleScript, parseScreenScale, toPointCoordinates, createGuiTools } = await import(
	"../dist/agent/gui-tools.js"
);

describe("GUI automation script builders", () => {
	it("clicks once for a left click and twice with a delay for a double click", () => {
		assert.equal(buildClickScript(120, 480), 'tell application "System Events"\n\tclick at {120, 480}\nend tell');
		const double = buildClickScript(12, 34, "double");
		assert.equal(double.match(/click at \{12, 34\}/g)?.length, 2);
		assert.match(double, /delay 0\.08/);
	});

	it("rejects fractional or negative click coordinates", () => {
		assert.throws(() => buildClickScript(1.5, 2), /non-negative integers/);
		assert.throws(() => buildClickScript(-1, 2), /non-negative integers/);
	});

	it("maps named keys to key codes and applies modifiers", () => {
		assert.equal(buildKeyScript("Return"), 'tell application "System Events"\n\tkey code 36\nend tell');
		assert.match(buildKeyScript("RETURN", ["command", "shift"]), /key code 36 using \{command down, shift down\}/);
		assert.match(buildKeyScript("f12"), /key code 111/);
		assert.throws(() => buildKeyScript("nope"), /Unsupported key: nope/);
	});

	it("builds screencapture argv for full screen and window captures", () => {
		assert.deepEqual(buildScreencaptureArgs({ outPath: "/tmp/a.png" }), ["-x", "/tmp/a.png"]);
		assert.deepEqual(
			buildScreencaptureArgs({ outPath: "/tmp/a.png", region: { x: 10, y: 20, width: 300, height: 200 }, windowId: 42 }),
			["-x", "-l42", "-R10,20,300,200", "/tmp/a.png"],
		);
		assert.throws(() => buildScreencaptureArgs({ outPath: "/tmp/a.png", windowId: 0 }), /positive integer/);
	});
});

describe("GUI typing", () => {
	it("passes the text as an osascript argv item instead of an environment variable", () => {
		const script = buildKeystrokeScript();
		assert.match(script, /^on run argv/);
		assert.match(script, /item 1 of argv/);
		assert.doesNotMatch(script, /ObjC\.import/);
		assert.doesNotMatch(script, /AETHER_GUI_TEXT/);
		assert.deepEqual(buildOsascriptArgs(script, ""), ["-e", script, ""]);
		assert.deepEqual(buildOsascriptArgs(script), ["-e", script]);
	});

	it("sends Return between lines instead of a literal newline", () => {
		const script = buildKeystrokeScript();
		assert.match(script, /if segmentIndex > 1 then key code 36/);
		assert.match(script, /set AppleScript's text item delimiters to linefeed/);
	});
});

describe("display scale bridging", () => {
	it("maps a screenshot pixel back to a logical click point", () => {
		assert.deepEqual(toPointCoordinates(1400, 800, 2), { x: 700, y: 400 });
		assert.deepEqual(toPointCoordinates(1400, 800, 1), { x: 1400, y: 800 });
		assert.throws(() => toPointCoordinates(1, 1, 0), /Unsupported screen scale factor/);
	});

	it("reads the scale script output and falls back to 1x", () => {
		assert.equal(parseScreenScale("200\n"), 2);
		assert.equal(parseScreenScale("100"), 1);
		assert.equal(parseScreenScale(""), 1);
		assert.equal(parseScreenScale("garbage"), 1);
	});

	it("keeps the pixel/logical widths out of the AppleScript source by quoting the shell read", () => {
		const script = buildScreenScaleScript();
		assert.match(script, /SPDisplaysDataType/);
		assert.match(script, /bounds of window of desktop/);
		assert.doesNotMatch(script, /on run argv/);
	});
});

describe("gui tool definitions", () => {
	it("exposes the four macOS tools with parameter schemas", () => {
		const tools = createGuiTools("/tmp", "mandate-under-test");
		assert.deepEqual(tools.map((tool) => tool.name), ["gui_screenshot", "gui_click", "gui_type", "gui_key"]);
		for (const tool of tools) {
			assert.equal(typeof tool.execute, "function", `${tool.name} needs an execute handler`);
			assert.ok(tool.parameters, `${tool.name} needs a parameter schema`);
		}
	});
});
